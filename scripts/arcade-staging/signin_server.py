"""Dev-only account picker for Arcade staging, served under /staging/ on the staging page origin.

Signing in is a normal Supabase password grant against the staging project's own auth
service, for seeded test accounts whose passwords exist only in this host's state file.
Production never runs this file, and it refuses to start outside the staging guard.
"""
import html
import json
import os
import sys
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

from staging_guard import SUPABASE_URL, require_staging

PORT = 8873
ORIGINS = require_staging()
PAGE = urlsplit(ORIGINS.page)
STORAGE_KEY = f"sb-{urlsplit(ORIGINS.supabase).hostname.split('.')[0]}-auth-token"
ACCOUNTS = json.loads(Path(os.environ["ARCADE_STAGING_ACCOUNTS"]).read_text())
ANON_KEY = os.environ["ARCADE_STAGING_ANON_KEY"]
SCRIPT = """const d = document.currentScript.dataset;
const status = document.getElementById('status');
fetch('/staging/session?as=' + encodeURIComponent(d.as), {method: 'POST'})
  .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
  .then(session => { localStorage.setItem(d.key, JSON.stringify(session)); location.replace(d.next); })
  .catch(error => { status.textContent = 'Sign-in failed: ' + error.message; });
"""
STYLE = ("body{font:16px system-ui;background:#101522;color:#f2ece4;max-width:34rem;margin:3rem auto;padding:0 1rem}"
         "a{color:#ffcf8a}li{margin:.5rem 0}code{color:#c9bdd8}")


def safe_next(values: list[str]) -> str:
    target = values[0] if values else "/arcade"
    return target if target.startswith("/") and not target.startswith("//") else "/arcade"


def password_grant(account: dict) -> dict:
    request = urllib.request.Request(
        SUPABASE_URL + "/auth/v1/token?grant_type=password",
        data=json.dumps({"email": account["email"], "password": account["password"]}).encode(),
        headers={"apikey": ANON_KEY, "Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


class Handler(BaseHTTPRequestHandler):
    server_version = "arcade-staging-signin"

    def log_message(self, *_):
        pass

    def on_staging_host(self) -> bool:
        return self.headers.get("Host", "").lower() in {PAGE.netloc, PAGE.hostname}

    def reply(self, status: int, body: bytes, kind: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def page(self, title: str, body: str) -> None:
        document = (f"<!doctype html><meta charset=utf-8><title>{html.escape(title)}</title>"
                    f"<link rel=stylesheet href=/staging/style.css>{body}")
        self.reply(200, document.encode(), "text/html; charset=utf-8")

    def do_GET(self):
        if not self.on_staging_host():
            return self.reply(404, b"Not found", "text/plain")
        url = urlsplit(self.path)
        query = parse_qs(url.query)
        if url.path == "/staging/signin.js":
            return self.reply(200, SCRIPT.encode(), "text/javascript; charset=utf-8")
        if url.path == "/staging/style.css":
            return self.reply(200, STYLE.encode(), "text/css; charset=utf-8")
        if url.path in {"/staging", "/staging/"}:
            target = safe_next(query.get("next", []))
            rows = "".join(
                f"<li><a href='/staging/as/{quote(name)}?next={quote(target)}'>{html.escape(account['name'])}</a>"
                f" <code>{html.escape(name)}</code></li>" for name, account in ACCOUNTS.items())
            return self.page("Arcade staging sign-in", "<h1>Arcade staging</h1><p>Test accounts on this tailnet "
                             "environment only. Pick one to sign in; use a second browser profile or a private "
                             f"window to play as a second account.</p><ul>{rows}</ul>")
        if url.path.startswith("/staging/as/"):
            name = url.path.removeprefix("/staging/as/")
            if name not in ACCOUNTS:
                return self.reply(404, b"No such test account", "text/plain")
            target = safe_next(query.get("next", []))
            return self.page("Signing in", f"<p id=status>Signing in as {html.escape(ACCOUNTS[name]['name'])}...</p>"
                             f"<script src=/staging/signin.js data-as='{html.escape(name)}' "
                             f"data-key='{html.escape(STORAGE_KEY)}' data-next='{html.escape(target)}'></script>")
        return self.reply(404, b"Not found", "text/plain")

    def do_POST(self):
        url = urlsplit(self.path)
        name = parse_qs(url.query).get("as", [""])[0]
        if not self.on_staging_host() or url.path != "/staging/session":
            return self.reply(404, b"Not found", "text/plain")
        if name not in ACCOUNTS:
            return self.reply(404, b"No such test account", "text/plain")
        try:
            session = password_grant(ACCOUNTS[name])
        except urllib.error.HTTPError as error:
            return self.reply(502, f"Staging auth refused: {error.code}".encode(), "text/plain")
        self.reply(200, json.dumps(session).encode(), "application/json")


if __name__ == "__main__":
    print(f"Arcade staging sign-in on 127.0.0.1:{PORT} for {ORIGINS.page}", file=sys.stderr, flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
