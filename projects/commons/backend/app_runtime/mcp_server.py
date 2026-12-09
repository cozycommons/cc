"""Vendor-neutral stdio MCP adapter; credentials remain in the client environment."""

from mcp_sdk_validation import FastMCP

from .client import call, segment
from .core import slug

mcp = FastMCP("Cozy Commons apps (local)")


@mcp.tool()
def list_apps(details: bool = False) -> list:
    """List apps this person can access and their published services."""
    return call("GET", "/api/apps?details=true" if details else "/api/apps")


@mcp.tool()
def create_app(name: str) -> dict:
    """Create an app with persistent workspace storage and local Git repo on main.

    Requires platform creation permission, separate from contributing to an app.
    A mock app comes with a private demo service.
    """
    return call("POST", "/api/apps", {"name": name})


@mcp.tool()
def set_app_member(app: str, user: str, role: str) -> dict:
    """As owner, grant a known local user viewer/contributor access, or revoke with none."""
    return call(
        "PUT", f"/api/apps/{segment(app)}/members/{segment(user)}", {"role": role}
    )


@mcp.tool()
def ask_app(app: str, instruction: str, idempotency_key: str) -> dict:
    """Queue a Steward instruction. Reuse the same key when retrying a request."""
    if not instruction.strip() or not idempotency_key.strip():
        raise ValueError("Instruction and idempotency key are required")
    return call("POST", f"/api/apps/{slug(app)}/steward",
                {"instruction": instruction, "idempotency_key": idempotency_key})


@mcp.tool()
def app_status(app: str) -> dict:
    """Read app status and, for contributors, Steward history."""
    return call("GET", f"/api/apps/{slug(app)}/status")


# Match the canonical closed-object contract, including direct SDK dispatch.
for tool in mcp._tool_manager.list_tools():
    tool.fn_metadata.arg_model.model_config['extra'] = 'forbid'
    tool.fn_metadata.arg_model.model_rebuild(force=True)
    tool.parameters['additionalProperties'] = False


if __name__ == "__main__":
    mcp.run(transport="stdio")
