"""Server-rendered Cozy Apps pages and owner forms."""

from html import escape
from urllib.parse import quote

COMMONS_URL = "https://cozycommons.dev"

PORTAL_CSS = """
    :root {
      color-scheme: light;
      --background: #f2eadb;
      --card: #faf6ee;
      --muted: #e7dcc5;
      --secondary: var(--muted);
      --input: var(--muted);
      --foreground: #3d2f29;
      --heading: #2d2422;
      --muted-foreground: #635346;
      --primary: #465243;
      --primary-hover: #53624f;
      --primary-active: #394535;
      --primary-foreground: #f2eadb;
      --destructive: #923b30;
      --destructive-foreground: #f2eadb;
      --border: rgba(61, 47, 41, 0.24);
      --shadow: rgba(70, 47, 32, 0.12);
      --serif: Georgia, 'Times New Roman', serif;
      --sans: 'Trebuchet MS', 'Segoe UI', sans-serif;
      --mono: 'Courier New', Courier, monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        color-scheme: dark;
        --background: #2d2422;
        --card: #372b25;
        --muted: #43342c;
        --input: #251d1b;
        --foreground: #f2eadb;
        --heading: #f2eadb;
        --muted-foreground: #cbb9a2;
        --primary: #b5c39f;
        --primary-hover: #c8d2b8;
        --primary-active: #a6b690;
        --primary-foreground: #292f24;
        --destructive: #f7a18e;
        --destructive-foreground: #2d2422;
        --border: rgba(242, 234, 219, 0.24);
        --shadow: rgba(0, 0, 0, 0.22);
      }
    }
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; background: var(--background); color: var(--foreground); font: 1rem/1.55 var(--sans); }
    .shell { max-inline-size: 50rem; margin-inline: auto; padding: 1rem clamp(1rem, 5vw, 2rem) 3rem; }
    .site-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
                   gap: .75rem; border-block-end: 1px solid var(--border); padding-block-end: .75rem;
                   margin-block-end: clamp(1.5rem, 5vw, 3rem); }
    .site-header a { display: inline-flex; align-items: center; min-block-size: 44px; }
    .site-header > a { font: bold 1.125rem var(--serif); }
    h1, h2, h3 { margin: 0; color: var(--heading); font-family: var(--serif); line-height: 1.18;
                 letter-spacing: -.015em; text-wrap: balance; overflow-wrap: anywhere; }
    h1 { font-size: clamp(2rem, 6vw, 3rem); margin-block-end: 1rem; }
    h2 { font-size: 1.5rem; }
    h3 { font-size: 1.125rem; }
    p, li { max-inline-size: 65ch; text-wrap: pretty; }
    p { margin-block: .75rem; }
    code { font-family: var(--mono); overflow-wrap: anywhere; }
    a { color: var(--primary); text-underline-offset: .2em; }
    a:hover { color: var(--primary-hover); }
    a:active { color: var(--primary-active); }
    :focus-visible { outline: 2px solid var(--primary); outline-offset: 3px; }
    .card { padding: clamp(1rem, 4vw, 1.5rem); background: var(--card); border: 1px solid var(--border);
            border-radius: 22px 17px 25px 15px / 18px 23px 15px 25px; box-shadow: 0 .4rem 1rem var(--shadow); }
    .stack { display: grid; gap: 1rem; }
    .cluster { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem .75rem; }
    .actions { margin-block-start: 1rem; }
    .button, button { display: inline-flex; align-items: center; justify-content: center; min-block-size: 44px;
                      padding: .5rem .875rem; border: 1px solid transparent; border-radius: 9px 7px 10px 6px;
                      background: var(--primary); color: var(--primary-foreground); cursor: pointer;
                      font: 700 1rem/1.25 var(--sans); text-decoration: none; }
    .button:hover, button:hover { background: var(--primary-hover); color: var(--primary-foreground); }
    .button:active, button:active { background: var(--primary-active); color: var(--primary-foreground); }
    .secondary { background: var(--secondary); color: var(--primary); border-color: var(--primary); }
    .danger, .danger:hover, .danger:active { background: var(--destructive); color: var(--destructive-foreground); }
    .danger:hover { text-decoration: underline; }
    .muted, footer { color: var(--muted-foreground); }
    .badge { display: inline-block; border-radius: 999px; padding: .125rem .625rem;
             background: var(--muted); color: var(--muted-foreground); font-size: .875rem; }
    .rows { list-style: none; margin: .75rem 0 0; padding: 0; }
    .rows li { padding-block: .375rem; }
    .rows a { display: inline-flex; align-items: center; min-block-size: 44px; overflow-wrap: anywhere; }
    details { border-block-start: 1px solid var(--border); }
    details:first-of-type { margin-block-start: 1rem; }
    summary { font-weight: 700; cursor: pointer; min-block-size: 44px; padding-block: .625rem; }
    details form { margin-block: .75rem; }
    .field { display: grid; gap: .25rem; min-inline-size: 0; max-inline-size: 100%; }
    input, select { font: inherit; max-inline-size: 100%; accent-color: var(--primary); }
    input:not([type="checkbox"]), select {
      min-block-size: 44px; padding: .375rem .625rem; background: var(--input); color: var(--foreground);
      border: 1px solid var(--muted-foreground); border-radius: 7px;
    }
    input[name="user_id"] { inline-size: min(100%, 38ch); font-family: var(--mono); }
    .choice { display: inline-flex; align-items: center; gap: .25rem; min-block-size: 44px; }
    fieldset { min-inline-size: 0; margin: 0; padding: .75rem; border: 1px solid var(--border); border-radius: 8px; }
    .endpoint { background: var(--input); padding: .75rem; border-radius: 8px; }
    .steps { padding-inline-start: 1.375rem; }
    .steps li + li { margin-block-start: .5rem; }
    footer { margin-block-start: 1.5rem; }
    footer p { margin: 0; }
    .intro { margin-block-end: 1.25rem; }
    .app-heading { gap: .5rem; }
    .app-admin { margin-block-end: 1.25rem; }
    .member-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
                  gap: .5rem 1rem; border-block-end: 1px solid var(--border); overflow-wrap: anywhere; }
    .rows .member-row { padding-block: .75rem; }
    .member-controls form { margin: 0; }
    .feedback { background: var(--muted); border-inline-start: 3px solid var(--primary); padding: .5rem .75rem; }
    .feedback.error { border-color: var(--destructive); }
    .endpoint a { overflow-wrap: anywhere; min-block-size: 44px; display: inline-flex; align-items: center; }
"""


def page(title, content, *, nav="", footer=""):
    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="alternate" type="text/plain" href="/llms.txt">
  <title>{escape(title)} · Cozy Commons</title>
  <style>{PORTAL_CSS}</style>
</head>
<body>
  <div class="shell">
    <header class="site-header">
      <a href="{COMMONS_URL}">Cozy Commons</a>
      {nav}
    </header>
    <main>
      <h1>{escape(title)}</h1>
      {content}
    </main>
    {footer}
  </div>
</body>
</html>"""


NOTICES = {
    "member_saved": "Member access saved.",
    "member_removed": "Explicit member access removed.",
    "route_saved": "Route visibility saved.",
    "route_removed": "Route removed.",
}
ERRORS = {
    "invalid_user_id": "Enter a valid Commons user ID.",
    "invalid_role": "Choose a supported role.",
    "owner_locked": "The manifest owner and sole owner must retain ownership.",
    "email_admin_only": "Only Commons admins can add members by email. Use the Commons user ID.",
    "member_not_found": "No verified Commons account matches that email.",
    "lookup_unavailable": "Account lookup is temporarily unavailable. Try again shortly.",
}
ADMIN_URL = COMMONS_URL + "/admin?section=projects"
CHAT_INVITE_URL = ADMIN_URL + "&amp;project=chat"


def app_card(record, csrf, who, profiles, caller_is_admin, open_app, notice, error):
    name = record["name"]
    title = escape(name.replace("-", " ").title())
    routes = record["routes"]
    public = routes.get("default", {}).get("public", False)
    visibility = "Public · signed-in users are members" if public else "Private · invite only"
    if len(routes) > 1:
        visibility = "Default: Public" if public else "Default: Private"
    default_badge = f'<span class="badge">{visibility}</span>' if "default" in routes else ""
    links = []
    for service, route in routes.items():
        label = f"Open {title}" if service == "default" else f"Open {escape(service)}"
        badge = "Public" if route.get("public") else "Private"
        links.append(f'<div class="cluster"><a class="button" href="{escape(route["url"])}">{label}</a>'
                     f'<span class="badge">{badge}</span></div>')
    services = f'<div class="cluster actions">{"".join(links)}</div>' if links else '<p class="muted">No routes available.</p>'
    path = "/apps/" + quote(name, safe="")
    management = ""
    if csrf and "members" in record:
        management = owner_forms(path, record, csrf, who, profiles, caller_is_admin, open_app == name, notice, error)
    status = "" if record["status"] in {"active", "running"} else f'<span class="badge">{escape(record["status"])}</span>'
    return f"""
    <section class="card" id="app-{escape(name)}">
      <div class="stack app-heading">
        <h2>{title}</h2>
        <div class="cluster">
          {default_badge}
          <span class="badge">Your role: {escape(record["role"].title())}</span>
          {status}
        </div>
      </div>
      {services}
      {management}
    </section>
    """


def role_options(selected):
    return "".join(f'<option value="{role}"{" selected" if selected == role else ""}>{role.title()}</option>'
                   for role in ("member", "contributor", "owner"))


def member_row(path, csrf_field, uid, role, profile, who, manifest_owner, owner_count):
    name = profile.get("display_name")
    email = profile.get("email")
    short_id = escape("…" + uid[-6:])
    name_label = escape(name) if name else f"Unnamed account · {short_id}"
    shortcode = f'<code title="{escape(uid)}">{short_id}</code>' if name else ""
    you = '<span class="badge">You</span>' if uid == who else ""
    email_label = f'<span>{escape(email)}</span>' if email else ""
    if uid == manifest_owner:
        controls = '<p><span class="badge">Owner (manifest)</span> <span class="muted">Managed by the app manifest.</span></p>'
    elif role == "owner" and owner_count == 1:
        controls = '<p><span class="badge">Sole owner</span> <span class="muted">Add another owner to change this role.</span></p>'
    else:
        identity = f'{csrf_field}<input type="hidden" name="user_id" value="{escape(uid)}">'
        controls = f"""
        <div class="cluster member-controls">
          <form class="cluster" method="post" action="{path}/members">
            {identity}
            <label class="cluster">Change role <select name="role" aria-label="Change role for {name_label}">
              {role_options(role)}
            </select></label>
            <button class="secondary">Update</button>
          </form>
          <form method="post" action="{path}/members">
            {identity}
            <button class="danger" name="role" value="none" aria-label="Remove {name_label}">Remove</button>
          </form>
        </div>
        """
    return f"""
    <li class="member-row">
      <div>
        <div class="cluster"><strong title="{escape(uid)}">{name_label}</strong>{you}</div>
        <div class="cluster muted">{email_label}{shortcode}</div>
      </div>
      {controls}
    </li>
    """


def owner_forms(path, record, csrf, who, profiles, caller_is_admin, selected, notice, error):
    members, routes = record["members"], record["routes"]
    csrf_field = f'<input type="hidden" name="csrf" value="{escape(csrf)}">'
    edge = record.get("runtime") == "edge"
    manifest_owner = record.get("owner") if edge else None
    owner_count = list(members.values()).count("owner")
    member_rows = [
        member_row(path, csrf_field, uid, members[uid], profiles.get(uid, {}), who, manifest_owner, owner_count)
        for uid in sorted(members, key=lambda uid: (
            members[uid] != "owner", (profiles.get(uid, {}).get("display_name") or "").casefold(), uid))
    ]
    default = routes.get("default", {})
    route_forms = [route_form(path, csrf_field, service, route) for service, route in routes.items()]
    route_forms.append(route_form(path, csrf_field))
    default_route = (
        '<p>Default visibility is declared in <code>infra/apps/edge/apps.json</code> and reconciled on deploy.</p>'
        if edge else ""
    )
    label = "Email or Commons user ID" if caller_is_admin else "Commons user ID"
    max_length = 320 if caller_is_admin else 36
    placeholder = "name@example.com or UUID" if caller_is_admin else "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
    hint_id = f'hint-{escape(record["name"])}'
    hint = "" if caller_is_admin else (
        f'<p class="muted" id="{hint_id}">Ask the person for the Commons user ID shown at the bottom of apps.cozycommons.dev.</p>'
    )
    description = "" if caller_is_admin else f'aria-describedby="{hint_id}"'
    public_note = ('<p class="muted">Because this app is public, removing an explicit role leaves signed-in users '
                   'with standard Member access.</p>') if default.get("public") else ""
    banner = ""
    if selected and error in ERRORS:
        banner = f'<p class="feedback error" role="alert">{ERRORS[error]}</p>'
    elif selected and notice in NOTICES:
        banner = f'<p class="feedback" role="status">{NOTICES[notice]}</p>'
    route_feedback = notice in {"route_saved", "route_removed"}
    status, route_status = ("", banner) if route_feedback else (banner, "")
    return f"""
    <details{" open" if selected else ""}>
      <summary>Manage members ({len(members)})</summary>
      {status}
      <ul class="rows">{"".join(member_rows)}</ul>
      {public_note}
      <h3>Add member</h3>
      <form class="cluster" method="post" action="{path}/members">
        {csrf_field}
        <label class="field">{label}
          <input name="identifier" required maxlength="{max_length}" placeholder="{placeholder}"
                 {description} autocomplete="off" spellcheck="false">
        </label>
        <label class="field">Role <select name="role">{role_options("member")}</select></label>
        <button>Add member</button>
      </form>
      {hint}
    </details>
    <details{" open" if selected and route_feedback else ""}>
      <summary>Route visibility</summary>
      {route_status}
      {default_route}
      {"".join(route_forms)}
    </details>
    """


def route_form(path, csrf_field, service="", route=None):
    if route is None:
        legend = "Add a route"
        service_field = '<label class="field">Service name <input name="service" required maxlength="30"></label>'
        route = {}
        buttons = '<button name="action" value="save">Add route</button>'
    else:
        service = escape(service)
        legend = "Default route" if service == "default" else service
        service_field = f'<input type="hidden" name="service" value="{service}">'
        buttons = ('<button name="action" value="save">Save visibility</button>'
                   '<button class="danger" name="action" value="remove">Remove route</button>')
    public = "checked" if route.get("public") else ""
    return f"""
    <form method="post" action="{path}/routes">
      {csrf_field}
      <fieldset>
        <legend>{legend}</legend>
        {service_field}
        <div class="cluster">
          <label class="choice"><input type="checkbox" name="public" {public}> Public</label>
          {buttons}
        </div>
      </fieldset>
    </form>
    """


def dashboard(records, csrf=None, who=None, *, profiles=None, caller_is_admin=False,
              open_app=None, notice=None, error=None, revision=None):
    profiles = profiles or {}
    cards = "".join(app_card(record, csrf, who, profiles, caller_is_admin, open_app, notice, error)
                    for record in records) or '<p class="card">No apps are available to your account.</p>'
    logout = footer = admin_links = admin_callout = ""
    if csrf and who:
        logout = f"""
        <form method="post" action="/_commons/logout?return_to_portal=1">
          <input type="hidden" name="csrf" value="{escape(csrf)}">
          <button class="secondary">Sign out</button>
        </form>
        """
        name = profiles.get(who, {}).get("display_name")
        signed_in = f"<p>Signed in as <strong>{escape(name)}</strong></p>" if name else ""
        footer = f'''<footer class="card">{signed_in}
          <p>Your Commons user ID: <code>{escape(who)}</code></p>
        </footer>'''
    if caller_is_admin:
        admin_links = f'''<a href="{ADMIN_URL}">Projects &amp; Chat (Admin)</a>
          <a href="{CHAT_INVITE_URL}">Invite to Cozy Chat</a>'''
        admin_callout = f"""
        <aside class="card app-admin">
          <h2>Commons Admin</h2>
          <p>Manage Commons-wide users, Cozy Chat invites, and all projects at cozycommons.dev/admin.</p>
          <div class="cluster">
            <a class="button" href="{CHAT_INVITE_URL}">Invite to Cozy Chat</a>
            <a class="button secondary" href="{ADMIN_URL}">Open Admin →</a>
          </div>
        </aside>
        """
    nav = f'<nav class="cluster" aria-label="Apps"><a href="/connect">Connect an agent</a>{admin_links}{logout}</nav>'
    intro = '<p class="intro">Open your apps and manage access to the apps you own.</p>'
    if revision:
        footer += f'<script defer src="/directory.js" data-revision="{escape(revision)}"></script>'
    return page("Cozy Apps", f'{intro}{admin_callout}<div class="stack">{cards}</div>', nav=nav, footer=footer)
