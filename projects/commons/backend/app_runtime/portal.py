"""Server-rendered app directory and owner forms."""

from html import escape
from urllib.parse import quote


def app_card(record, csrf):
    name = record["name"]
    routes = record["routes"]
    links = []
    for service, route in routes.items():
        audience = "Public" if route.get("public") else "Members" if route.get("viewers") else "Contributors"
        links.append(f'<li><a href="{escape(route["url"])}">{escape(service)}</a> · {audience}</li>')
    services = f'<ul>{"".join(links)}</ul>' if links else '<p>No routes published</p>'
    path = "/apps/" + quote(name, safe="")
    management = owner_forms(path, record["members"], routes, csrf) if csrf and "members" in record else ""
    return f"""
    <section>
      <h2>{escape(name)}</h2>
      <p>{escape(record["status"])} · {escape(record["role"])}</p>
      {services}
      {management}
    </section>
    """


def owner_forms(path, members, routes, csrf):
    csrf_field = f'<input type="hidden" name="csrf" value="{escape(csrf)}">'
    member_list = "".join(f"<li><code>{escape(user)}</code> · {escape(role)}</li>" for user, role in sorted(members.items()))
    route_forms = []
    for service, route in routes.items():
        service = escape(service)
        route_forms.append(route_form(path, csrf_field, service, route))
    route_forms.append(route_form(path, csrf_field))
    return f"""
    <details>
      <summary>Manage members</summary>
      <ul>{member_list}</ul>
      <form method="post" action="{path}/members">
        {csrf_field}
        <label>Commons user ID <input name="user_id" required maxlength="36"></label>
        <label>Role <select name="role">
          <option value="viewer">Viewer</option>
          <option value="contributor">Contributor</option>
          <option value="none">Remove access</option>
        </select></label>
        <button>Update membership</button>
      </form>
    </details>
    <details>
      <summary>Manage routes</summary>
      {"".join(route_forms)}
    </details>
    """


def route_form(path, csrf_field, service="", route=None):
    if route is None:
        service_field = '<label>Service name <input name="service" required maxlength="30"></label>'
        route = {}
        buttons = '<button name="action" value="save">Add route</button>'
    else:
        service_field = f'<span>{service}</span><input type="hidden" name="service" value="{service}">'
        buttons = ('<button name="action" value="save">Save route</button>'
                   '<button name="action" value="remove">Remove route</button>')
    public = "checked" if route.get("public") else ""
    viewers = "checked" if route.get("viewers") else ""
    return f"""
    <form method="post" action="{path}/routes">
      {csrf_field}
      {service_field}
      <label><input type="checkbox" name="public" {public}> Public</label>
      <label><input type="checkbox" name="viewers" {viewers}> Allow viewers</label>
      {buttons}
    </form>
    """


def dashboard(records, csrf=None, who=None):
    cards = "".join(app_card(record, csrf) for record in records) or "<p>No apps are available to your account.</p>"
    session = ""
    if csrf and who:
        session = f"""
        <p>Your Commons user ID <code>{escape(who)}</code></p>
        <form method="post" action="/_commons/logout">
          <input type="hidden" name="csrf" value="{escape(csrf)}">
          <button>Sign out</button>
        </form>
        """
    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="alternate" type="text/plain" href="/llms.txt">
  <title>Apps · Cozy Commons</title>
  <style>
    body {{ margin: 0; background: #f7f6f1; color: #292b26; font: 16px/1.55 system-ui, sans-serif; }}
    main {{ max-width: 760px; margin: 48px auto; padding: 0 24px; }}
    a {{ color: #375c49; text-underline-offset: 3px; }}
    section {{ border-top: 1px solid #d9d6ce; margin-top: 24px; }}
    details {{ margin: 12px 0; }}
    summary {{ cursor: pointer; }}
    form {{ display: flex; flex-wrap: wrap; gap: 12px; align-items: center; margin: 12px 0; }}
    input, select, button {{ font: inherit; max-width: 100%; }}
    code {{ overflow-wrap: anywhere; }}
    :focus-visible {{ outline: 2px solid #375c49; outline-offset: 3px; }}
  </style>
</head>
<body>
  <main>
    <h1>Cozy Commons Apps</h1>
    <nav aria-label="Apps"><a href="/connect">Connect an agent</a></nav>
    {cards}
    {session}
  </main>
</body>
</html>"""
