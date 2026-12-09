import os

from fastmcp.exceptions import ToolError


def caller_secret():
    # Proves to the manager that the request came from this backend, not just
    # from someone holding the user's Supabase token.
    value = os.environ.get('APPS_MANAGER_CALLER_SECRET', '')
    if len(value) < 32:
        raise ToolError('Apps hosting is not configured. Ask the platform owner to finish setup.')
    return value
