"""Public onboarding content for the Cozy Apps portal."""

from html import escape

from fastapi import APIRouter
from fastapi.responses import HTMLResponse, PlainTextResponse

from .portal import page

router = APIRouter()

MCP_ENDPOINT = "https://api.cozycommons.dev/mcp"
OAUTH_METADATA = "https://api.cozycommons.dev/.well-known/oauth-authorization-server"
RESOURCE_METADATA = "https://api.cozycommons.dev/.well-known/oauth-protected-resource/mcp"
TRANSPORT = "Use Streamable HTTP and OAuth with PKCE and dynamic client registration."

STEPS = (
    "Add the endpoint to your MCP client and choose OAuth. Ask before changing persistent client settings.",
    "In the browser, sign in to Cozy Commons with Google and review and approve the requested permissions.",
    'Call `list_projects`, then `enable_project("workout")` if Workout is off. Start with `workout_overview`.',
)
PERMISSIONS = (
    "`commons:read` allows reading data you can access. `commons:edit` allows tools to make changes.",
    "Workout keeps each Commons user's data in a separate SQLite Durable Object. Tools operate within the signed-in user's access.",
    "Preview changes where supported and ask for confirmation before committing writes. Keep passwords, sign-in codes, tokens, and client secrets out of agent chat.",
)
CLIENTS = (
    ("Claude web/Desktop", "Open Customize → Connectors → Add custom connector. Add the endpoint with OAuth."),
    (
        "Claude Code",
        f"Run `claude mcp add --transport http cozy-commons {MCP_ENDPOINT}`. "
        "In Claude Code run `/mcp`, select cozy-commons, and choose Authenticate.",
    ),
    (
        "Codex CLI",
        f"Run `codex mcp add cozy-commons --url {MCP_ENDPOINT}`, then `codex mcp login cozy-commons`.",
    ),
    ("Codex desktop", "In Settings → MCP servers, add the endpoint and choose Authenticate."),
    ("ChatGPT web", "Use a workspace with custom MCP servers enabled. Add the endpoint with OAuth and install it."),
)
METADATA = (
    ("OAuth server metadata", OAUTH_METADATA),
    ("Protected resource metadata", RESOURCE_METADATA),
)


def text_setup():
    lines = [
        f"MCP endpoint: {MCP_ENDPOINT}",
        TRANSPORT,
        *(f"{label}: {url}" for label, url in METADATA),
        "",
        "Connection steps",
        *(f"{i}. {step}" for i, step in enumerate(STEPS, start=1)),
        "",
        "Permissions and data",
        *PERMISSIONS,
        "",
        "Client setup",
        *(f"- {client}: {instructions}" for client, instructions in CLIENTS),
    ]
    return "\n".join(lines).replace("`", "") + "\n"


def inline_code(text):
    parts = [escape(part, quote=False) for part in text.split("`")]
    return "".join(part if i % 2 == 0 else f"<code>{part}</code>" for i, part in enumerate(parts))


def landing_page() -> str:
    return page("Cozy Apps", """
    <section class="card">
      <h2>Sign in to your apps</h2>
      <p>Cozy Apps run on Cloudflare Workers with SQLite Durable Objects and use Cozy Commons sign-in.</p>
      <div class="cluster actions">
        <a class="button" href="/_commons/login">Sign in with Google</a>
        <a class="button secondary" href="/connect">Connect an agent</a>
      </div>
    </section>
    """)


@router.get("/connect", response_class=HTMLResponse)
def connect_page():
    steps = "".join(f"<li>{inline_code(step)}</li>" for step in STEPS)
    permissions = "".join(f"<p>{inline_code(paragraph)}</p>" for paragraph in PERMISSIONS)
    clients = "".join(f"<li><strong>{client}</strong> {inline_code(instructions)}</li>"
                      for client, instructions in CLIENTS)
    metadata = "".join(f'<li><a href="{url}">{label}</a></li>' for label, url in METADATA)
    return page("Connect an agent", f"""
    <div class="stack">
      <section class="card">
        <h2>MCP endpoint</h2>
        <p class="endpoint"><code><a href="{MCP_ENDPOINT}">{MCP_ENDPOINT}</a></code></p>
        <p>{TRANSPORT}</p>
        <ol class="steps">{steps}</ol>
      </section>
      <section class="card">
        <h2>Permissions and data</h2>
        {permissions}
      </section>
      <section class="card">
        <h2>Client setup</h2>
        <ul class="steps">{clients}</ul>
        <ul class="steps">{metadata}<li><a href="/agent-setup.txt">Plain-text setup guide</a></li></ul>
      </section>
    </div>
    """, nav='<nav aria-label="Apps"><a href="/">Cozy Apps</a></nav>')


@router.get("/agent-setup.txt", response_class=PlainTextResponse)
def agent_setup():
    return "Cozy Apps agent setup\n\n" + text_setup()


@router.get("/llms.txt", response_class=PlainTextResponse)
def llms():
    return (
        "# Cozy Apps\n\n"
        "Browser setup: https://apps.cozycommons.dev/connect\n"
        "Plain-text setup: https://apps.cozycommons.dev/agent-setup.txt\n\n"
        + text_setup()
    )
