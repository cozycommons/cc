"""Server-rendered forms for the signed-in Apps portal."""
from html import escape
import secrets


def form(name, csrf, action, label, fields="", **values):
    hidden = "".join(f'<input type="hidden" name="{key}" value="{escape(str(value), quote=True)}">'
                     for key, value in {"csrf": csrf, "action": action, **values}.items())
    return f'<form method="post" action="/apps/{name}/steward">{hidden}{fields}<button>{escape(label)}</button></form>'


def dashboard(records, history_for, csrf, who):
    sections = []
    for app in records:
        name, role = app["name"], app["role"]
        links = "".join(f'<li><a href="{escape(route["url"], quote=True)}">'
                        f'{escape("Open App" if service == "default" else service)}</a></li>'
                        for service, route in app["routes"].items())
        controls = ""
        if role in {"owner", "contributor"}:
            if app["status"] != "maintenance":
                controls += form(
                    name, csrf, "ask", "Send instruction",
                    '<label>Steward instruction<textarea name="instruction" required maxlength="16000" rows="3"></textarea></label>',
                    key=secrets.token_urlsafe(24),
                )
                controls += form(name, csrf, "stop", "Stop sandbox")
            history = []
            for row in history_for(name):
                actions = ""
                if row["kind"] == "prompt" and row["status"] in {"queued", "running"}:
                    actions = form(name, csrf, "cancel", "Cancel turn", request_id=row["id"])
                if row["checkpoint_id"] and not row["undone"] and row["status"] not in {"queued", "running"}:
                    actions += form(name, csrf, "undo", "Code Undo", checkpoint_id=row["checkpoint_id"])
                title = row["instruction"] or row["kind"].replace("-", " ").capitalize()
                history.append(
                    f'<li><strong>{escape(title)}</strong> · {escape(row["status"])}'
                    f'<p>{escape(row["summary"] or "")}</p>{actions}</li>'
                )
            controls += "<h3>Request history</h3>" + ("<ol>" + "".join(history) + "</ol>" if history else "<p>No requests yet.</p>")
        if role == "owner":
            members = "".join(f'<li><code>{escape(user)}</code> · {escape(member_role)}</li>'
                              for user, member_role in sorted(app["members"].items()))
            controls += "<h3>Members</h3><ul>" + members + "</ul>"
            controls += form(
                name, csrf, "member", "Save membership",
                '<label>Commons user ID<input name="user" required maxlength="36"></label>'
                '<label>Role<select name="role"><option>viewer</option><option>contributor</option>'
                '<option value="none">Remove access</option></select></label>',
            )
        sections.append(f'<section><h2>{escape(name)}</h2><p>{escape(app["status"])} · {escape(role)}</p>'
                        f'<ul>{links}</ul>{controls}</section>')
    return (
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        '<link rel="icon" type="image/svg+xml" href="/favicon.svg"><title>Cozy Commons Apps</title>'
        '<style>body{font:16px system-ui;max-width:760px;margin:40px auto;padding:0 20px;color:#292b26;background:#f7f6f1}'
        'section{padding:20px;margin-block:16px;background:white;border:1px solid #d6dacd;border-radius:10px}'
        'form,label,textarea{display:block;margin-block:8px} textarea{width:100%;box-sizing:border-box}'
        'a{color:#375c49} button,input,select,textarea{font:inherit}</style><main><h1>Apps</h1>'
        + ("".join(sections) if sections else "<p>No apps are shared with you yet.</p>")
        + f'<p>Your Commons user ID: <code>{escape(who)}</code></p>'
        + '<form method="post" action="/_commons/logout">'
        + f'<input type="hidden" name="csrf" value="{escape(csrf, quote=True)}"><button>Sign out</button></form></main></html>'
    )
