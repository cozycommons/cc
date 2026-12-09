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


def app_card(record, csrf):
    name = record["name"]
    title = escape(name.replace("-", " ").title())
    routes = record["routes"]
    links = []
    for service, route in routes.items():
        visibility = "Public" if route.get("public") else "Members" if route.get("viewers") else "Private"
        label = f"Open {title}" if service == "default" else f"Open {escape(service)}"
        links.append(f"""
        <li class="cluster">
          <a href="{escape(route["url"])}">{label}</a>
          <span class="badge">{visibility}</span>
        </li>
        """)
    services = f'<ul class="rows">{"".join(links)}</ul>' if links else '<p class="muted">No routes available.</p>'
    path = "/apps/" + quote(name, safe="")
    management = owner_forms(path, record["members"], routes, csrf) if csrf and "members" in record else ""
    status = "" if record["status"] in {"active", "running"} else f'<span class="badge">{escape(record["status"])}</span>'
    return f"""
    <section class="card">
      <div class="cluster">
        <h2>{title}</h2>
        <span class="badge">{escape(record["role"])}</span>
        {status}
      </div>
      {services}
      {management}
    </section>
    """


def owner_forms(path, members, routes, csrf):
    csrf_field = f'<input type="hidden" name="csrf" value="{escape(csrf)}">'
    member_rows = []
    for user, role in sorted(members.items()):
        user = escape(user)
        remove = "" if role == "owner" else f"""
        <form method="post" action="{path}/members">
          {csrf_field}
          <input type="hidden" name="user_id" value="{user}">
          <button class="danger" name="role" value="none" aria-label="Remove member {user}">Remove</button>
        </form>
        """
        member_rows.append(f'<li class="cluster"><code>{user}</code><span class="badge">{escape(role)}</span>{remove}</li>')
    route_forms = [route_form(path, csrf_field, service, route) for service, route in routes.items()]
    route_forms.append(route_form(path, csrf_field))
    return f"""
    <details>
      <summary>Manage members</summary>
      <ul class="rows">{"".join(member_rows)}</ul>
      <h3>Add member</h3>
      <form class="cluster" method="post" action="{path}/members">
        {csrf_field}
        <label class="field">Commons user ID <input name="user_id" required maxlength="36" size="36" spellcheck="false"></label>
        <label class="field">Role <select name="role">
          <option value="viewer">Viewer</option>
          <option value="contributor">Contributor</option>
        </select></label>
        <button>Add member</button>
      </form>
    </details>
    <details>
      <summary>Route visibility</summary>
      <p class="muted">Private routes are open to owners and contributors. Allow viewers for member access, or make a route public.</p>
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
    viewers = "checked" if route.get("viewers") else ""
    return f"""
    <form method="post" action="{path}/routes">
      {csrf_field}
      <fieldset>
        <legend>{legend}</legend>
        {service_field}
        <div class="cluster">
          <label class="choice"><input type="checkbox" name="public" {public}> Public</label>
          <label class="choice"><input type="checkbox" name="viewers" {viewers}> Allow viewers</label>
          {buttons}
        </div>
      </fieldset>
    </form>
    """


def dashboard(records, csrf=None, who=None):
    cards = "".join(app_card(record, csrf) for record in records) or '<p class="card">No apps are available to your account.</p>'
    logout = footer = ""
    if csrf and who:
        logout = f"""
        <form method="post" action="/_commons/logout?return_to_portal=1">
          <input type="hidden" name="csrf" value="{escape(csrf)}">
          <button class="secondary">Sign out</button>
        </form>
        """
        footer = f'<footer class="card"><p>Your Commons user ID <code>{escape(who)}</code></p></footer>'
    nav = f'<nav class="cluster" aria-label="Apps"><a href="/connect">Connect an agent</a>{logout}</nav>'
    return page("Cozy Apps", f'<div class="stack">{cards}</div>', nav=nav, footer=footer)
