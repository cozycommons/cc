"""Live, server-side admission for Commons-managed projects."""

import os
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from postgrest.exceptions import APIError

from route_usage import mark_verified_user

NO_STORE = {"Cache-Control": "private, no-store"}
DEFAULT_CHAT_URL = "https://chat.cozycommons.dev"
ACCESS_SOURCES = {"admin", "member", "contributor", "owner"}
router = APIRouter()
security = HTTPBearer(auto_error=False)


def chat_public_url() -> str:
    value = (
        os.environ.get("CHAT_ORIGIN", "").strip()
        or os.environ.get("CHAT_BOARD_URL", "").strip()
        or DEFAULT_CHAT_URL
    )
    parsed = urlsplit(value)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.port not in {None, 443}
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("Cozy Chat is not configured. Ask the platform owner to set CHAT_ORIGIN.")
    return value.rstrip("/")


def chat_env_member_emails() -> set[str]:
    configured = os.environ.get("CHAT_MEMBER_EMAILS", os.environ.get("BOARD_MEMBER_EMAILS", ""))
    return {email for value in configured.split(",") if (email := value.strip().lower())}


MANAGED_PROJECTS = {
    "chat": {"name": "Cozy Chat", "url": chat_public_url, "env_emails": chat_env_member_emails},
}


def managed_project(project):
    if project not in MANAGED_PROJECTS:
        raise HTTPException(404, "Project not found.", headers=NO_STORE)
    return MANAGED_PROJECTS[project]


def project_rpc(client, name, params):
    unavailable = "Project access is temporarily unavailable."
    try:
        return client.rpc(name, params).execute().data
    except APIError as exc:
        status, message = {
            "PT403": (403, "Access denied."),
            "PT404": (404, "Account not found."),
            "PT409": (409, exc.message or "Project access changed. Refresh before trying again."),
            "PT422": (422, "Invalid project access request or unverified account."),
        }.get(exc.code, (503, unavailable))
        raise HTTPException(status, message, headers=NO_STORE) from exc
    except Exception as exc:
        raise HTTPException(503, unavailable, headers=NO_STORE) from exc


def verified_email(user):
    if not getattr(user, "email_confirmed_at", None) or getattr(user, "is_anonymous", False):
        return None
    email = getattr(user, "email", None)
    return (email.strip().lower() or None) if isinstance(email, str) else None


def verified_caller(client, credentials):
    if credentials is None:
        raise HTTPException(401, "Sign in to continue.", headers=NO_STORE)
    try:
        user = client.auth.get_user(credentials.credentials).user
    except Exception as exc:
        raise HTTPException(401, "Invalid authentication token.", headers=NO_STORE) from exc
    if not user:
        raise HTTPException(401, "Invalid authentication token.", headers=NO_STORE)
    if not verified_email(user):
        raise HTTPException(403, "Access denied.", headers=NO_STORE)
    return user


def check_project_access(client, project, user):
    config = managed_project(project)
    email = verified_email(user)
    if not email:
        return None
    env_emails = config.get("env_emails")
    if env_emails and email in env_emails():
        return "env"
    source = project_rpc(client, "commons_check_project_access", {
        "p_project": project, "p_user_id": str(user.id),
    })
    return source if source in ACCESS_SOURCES else None


@router.get("/projects/{project}/access")
def project_access(
    project: str, request: Request, response: Response,
    credentials: HTTPAuthorizationCredentials | None = Depends(security),
):
    managed_project(project)
    client = request.app.state.analytics_supabase
    user = verified_caller(client, credentials)
    mark_verified_user(request, user)
    source = check_project_access(client, project, user)
    if source is None:
        raise HTTPException(403, "Access denied.", headers=NO_STORE)
    response.headers.update(NO_STORE)
    return {"allowed": True, "project": project, "source": source}
