"""Cozy VPN's private HTTP dashboard and CONNECT listeners behind Traefik."""
import asyncio
import base64
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import sqlite3
import time
import urllib.parse as url
import urllib.request as http
from http.cookies import SimpleCookie
from pathlib import Path
from uuid import UUID

from relay import HOST, splice

ORIGIN = 'https://vpn.cozycommons.dev'
API = 'https://api.cozycommons.dev/admin/session'
AUTH = 'https://dhjnrnhjghsulbevfhno.supabase.co/auth/v1'
COOKIE = '__Host-vpn'
PENDING = '__Host-vpn-flow'
sessions = {}
pending = {}
active = {}
clock = time.time


class NoRedirect(http.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def api(endpoint, headers, payload=None):
    req = http.Request(endpoint, headers=headers)
    if payload is not None:
        req.add_header('Content-Type', 'application/json')
        req.data = json.dumps(payload).encode()
    with http.build_opener(http.ProxyHandler({}), NoRedirect()).open(req, timeout=6) as response:
        if response.status != 200:
            raise ValueError()
        return json.loads(response.read(65536))


def admin(token):
    return str(UUID(api(API, {'Authorization': 'Bearer ' + token})['id']))


def database(path):
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.execute('''CREATE TABLE IF NOT EXISTS tokens (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, label TEXT NOT NULL,
        digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, used INTEGER)''')
    return db


def digest(token):
    return hashlib.sha256(token.encode('ascii')).hexdigest()


def issue(db, owner, label, lifetime):
    if not re.fullmatch(r'[a-zA-Z0-9 _.-]{1,48}', label) or lifetime not in (3600, 86400, 604800, 2592000):
        raise ValueError()
    token = 'ccvpn_' + secrets.token_urlsafe(32)
    with db:
        db.execute('DELETE FROM tokens WHERE expires<=?', (clock(),))
        if db.execute('SELECT count(*) FROM tokens WHERE owner=?', (owner,)).fetchone()[0] >= 20:
            raise ValueError()
        db.execute('INSERT INTO tokens VALUES(?,?,?,?,?,NULL)',
                   (secrets.token_hex(12), owner, label, digest(token), int(clock()) + lifetime))
    return token


def revoke(db, owner, key):
    with db:
        if db.execute('DELETE FROM tokens WHERE owner=? AND id=?', (owner, key)).rowcount:
            for task in list(active.get(key, ())):
                task.cancel()


def lookup(db, fingerprint):
    row = db.execute('SELECT * FROM tokens WHERE digest=? AND expires>?',
                     (fingerprint, clock())).fetchone()
    if row is None or not hmac.compare_digest(row['digest'], fingerprint):
        raise PermissionError()
    return row


async def allowed(owner):
    # The gateway cannot query the Commons database. A local read-only helper
    # can answer only the verified-admin predicate for a single UUID.
    path = os.environ.get('ROLE_SOCKET')
    if path:
        async with asyncio.timeout(6):
            reader, writer = await asyncio.open_unix_connection(path)
            try:
                writer.write((str(UUID(owner)) + '\n').encode())
                await writer.drain()
                return await reader.readline() == b'yes\n'
            finally:
                writer.close()
    for uid, token, expiry in list(sessions.values()):
        if uid == owner and expiry > clock():
            return await asyncio.to_thread(admin, token) == owner
    return False


async def headers(reader):
    raw = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 8)
    lines = raw[:-4].decode('latin1').split('\r\n')
    method, target, version = lines[0].split(' ')
    if version not in ('HTTP/1.1', 'HTTP/1.0'):
        raise ValueError()
    fields = {}
    for line in lines[1:]:
        name, value = line.split(':', 1)
        name = name.lower()
        if not re.fullmatch('[a-z0-9-]+', name) or name in fields:
            raise ValueError()
        fields[name] = value.strip()
    if 'transfer-encoding' in fields:
        raise ValueError()
    return method, target, fields


def credentials(fields):
    scheme, encoded = fields.get('proxy-authorization', ' ').split(' ', 1)
    if scheme.lower() != 'basic':
        raise PermissionError()
    auth = base64.b64decode(encoded, validate=True).decode('ascii')
    if not re.fullmatch(r'cc:ccvpn_[a-zA-Z0-9_-]{43}', auth):
        raise PermissionError()
    return digest(auth[3:])


async def monitor(db, fingerprint, interval=30):
    while True:
        row = lookup(db, fingerprint)
        await asyncio.sleep(max(0, min(interval, row['expires'] - clock())))
        if not await allowed(lookup(db, fingerprint)['owner']):
            return


async def proxy(db, reader, writer):
    relay = None
    key = None
    task = asyncio.current_task()
    try:
        method, target, fields = await headers(reader)
        host, _, port = target.rpartition(':')
        if method != 'CONNECT' or port != '443' or not HOST.fullmatch(host):
            writer.write(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
            return
        try:
            fingerprint = credentials(fields)
            row = lookup(db, fingerprint)
            key = row['id']
            if len(active.get(key, ())) >= 32 or not await allowed(row['owner']):
                raise PermissionError()
            lookup(db, fingerprint)
            if len(active.get(key, ())) >= 32:
                raise PermissionError()
            active.setdefault(key, set()).add(task)
        except Exception:
            writer.write(b'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Cozy VPN"\r\nContent-Length: 0\r\n\r\n')
            return
        async with asyncio.timeout(15):
            relay = await asyncio.open_connection(os.environ['RELAY_IP'], 18742)
            relay[1].write((os.environ['RELAY_KEY'] + ' ' + host + '\n').encode('ascii'))
            await relay[1].drain()
            if await relay[0].readline() != b'OK\n':
                writer.write(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
                return
        lookup(db, fingerprint)
        with db:
            db.execute('UPDATE tokens SET used=? WHERE id=?', (int(clock()), key))
        writer.write(b'HTTP/1.1 200 Connection Established\r\n\r\n')
        await writer.drain()
        jobs = [asyncio.create_task(splice((reader, writer), relay)),
                asyncio.create_task(monitor(db, fingerprint))]
        try:
            await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for job in jobs:
                job.cancel()
            await asyncio.gather(*jobs, return_exceptions=True)
    except Exception:
        pass
    finally:
        if key in active:
            active[key].discard(task)
            if not active[key]:
                del active[key]
        if relay:
            relay[1].close()
        writer.close()


def cookie(name, value, age):
    return f'Set-Cookie: {name}={value}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age={age}\r\n'


def reply(writer, status, body='', extra=''):
    data = body.encode()
    writer.write((f'HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {len(data)}\r\n'
                  'Content-Type: text/html; charset=utf-8\r\nCache-Control: private, no-store\r\n'
                  'Referrer-Policy: same-origin\r\nX-Content-Type-Options: nosniff\r\n'
                  "Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://dhjnrnhjghsulbevfhno.supabase.co https://accounts.google.com\r\n"
                  + extra + '\r\n').encode('ascii') + data)


def redirect(writer, path, cookies=''):
    reply(writer, '303 See Other', extra='Location: ' + path + '\r\n' + cookies)


def page(content):
    return Path(__file__).with_name('page.html').read_text().replace('<!--CONTENT-->', content)


def dashboard(db, owner, token=None):
    rows = db.execute('SELECT * FROM tokens WHERE owner=? AND expires>? ORDER BY expires', (owner, clock()))
    def date(value):
        return time.strftime('%b %d, %H:%M UTC', time.gmtime(value)) if value else 'Never'
    items = ''.join(f"""<li><span><b>{html.escape(row['label'])}</b><small>Expires {date(row['expires'])} · Last used {date(row['used'])}</small></span>
        <form method="post" action="/revoke"><button class="quiet" name="id" value="{row['id']}">Revoke</button></form></li>""" for row in rows)
    notice = '' if not token else f'''<section><h2>Save this token now</h2>
    <p>Store it as <code>CC_VPN_TOKEN</code> in your machine’s secret manager. It won’t appear again.</p>
    <input data-agent-secret readonly aria-label="New proxy token" value="{token}"><p><a href="/">Done</a></p></section>'''
    durations = '<option value="3600">1 hour</option>'
    if os.environ.get('ROLE_SOCKET'):
        durations += '<option value="86400">1 day</option><option value="604800">7 days</option><option value="2592000">30 days</option>'
    else:
        notice += '<p>Access requires an active dashboard session. Sign in again when it expires.</p>'
    return page(notice + f'''<section><h2>Agent credentials</h2><form method="post" action="/create">
    <input aria-label="Machine name" name="label" required maxlength="48" pattern="[A-Za-z0-9 _.\\-]+" placeholder="Machine name">
    <select name="ttl" aria-label="Lifetime">{durations}</select><button>Create token</button></form>
    <ul>{items or '<li>No active credentials</li>'}</ul></section>
    <section><h2>Connect a cloud machine</h2><p>Inject the token into the environment, then run</p>
    <pre>export HTTPS_PROXY="https://cc:$&#123;CC_VPN_TOKEN&#125;@proxy.cozycommons.dev:443"
curl --fail --silent --show-error https://api.ipify.org</pre>
    <p>HTTPS destinations on port 443 only. Apps must support an HTTPS proxy. Private networks are blocked.</p></section>
    <form method="post" action="/logout"><button class="quiet">Sign out</button></form>''')


async def portal(db, reader, writer):
    try:
        method, target, fields = await headers(reader)
        route = url.urlsplit(target)
        if fields.get('host') != 'vpn.cozycommons.dev' or method not in ('GET', 'POST'):
            raise ValueError()
        cookies = SimpleCookie(fields.get('cookie', ''))
        now = clock()
        for store in (pending, sessions):
            for k in list(store):
                if store[k][-1] <= now:
                    del store[k]
        if method == 'POST':
            if fields.get('origin') != ORIGIN or fields.get('content-type') != 'application/x-www-form-urlencoded':
                raise ValueError()
            size = int(fields.get('content-length', '0'))
            if not 0 <= size <= 512:
                raise ValueError()
            form = url.parse_qs((await asyncio.wait_for(reader.readexactly(size), 5)).decode(), max_num_fields=4)
        if method == 'POST' and route.path == '/login':
            if len(pending) >= 512:
                raise ValueError()
            flow, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(48)
            pending[flow] = (verifier, now + 600)
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
            query = url.urlencode(dict(provider='google', redirect_to=ORIGIN + '/callback',
                                       code_challenge=challenge, code_challenge_method='s256'))
            return redirect(writer, AUTH + '/authorize?' + query, cookie(PENDING, flow, 600))
        if method == 'GET' and route.path == '/callback':
            verifier, _ = pending.pop(cookies[PENDING].value)
            code = url.parse_qs(route.query, max_num_fields=12)['code'][0]
            result = await asyncio.to_thread(api, AUTH + '/token?grant_type=pkce',
                {'apikey': os.environ['CC_PUBLISHABLE_KEY']}, {'auth_code': code, 'code_verifier': verifier})
            token = result['access_token']
            owner = await asyncio.to_thread(admin, token)
            sid = secrets.token_urlsafe(32)
            sessions[sid] = (owner, token, now + min(3600, int(result['expires_in'])))
            return redirect(writer, '/', cookie(COOKIE, sid, 3600) + cookie(PENDING, '', 0))
        sid = cookies[COOKIE].value if COOKIE in cookies else ''
        if method == 'POST' and route.path == '/logout':
            sessions.pop(sid, None)
            return redirect(writer, '/', cookie(COOKIE, '', 0))
        if sid not in sessions:
            return reply(writer, '200 OK', page('''<section><h2>HTTPS proxy</h2>
            <p>Manage access for your cloud machines and agents.</p>
            <form method="post" action="/login"><button>Sign in with Cozy Commons</button></form></section>'''))
        owner, access, _ = sessions[sid]
        if await asyncio.to_thread(admin, access) != owner or sid not in sessions:
            sessions.pop(sid, None)
            raise PermissionError()
        if method == 'POST' and route.path == '/create':
            ttl = int(form['ttl'][0])
            if not os.environ.get('ROLE_SOCKET') and ttl != 3600:
                raise ValueError()
            if os.environ.get('ROLE_SOCKET') and not await allowed(owner):
                raise PermissionError()
            token = issue(db, owner, form['label'][0].strip(), ttl)
            return reply(writer, '200 OK', dashboard(db, owner, token))
        if method == 'POST' and route.path == '/revoke':
            revoke(db, owner, form['id'][0])
            return redirect(writer, '/')
        if method == 'GET' and route.path == '/':
            return reply(writer, '200 OK', dashboard(db, owner))
        reply(writer, '404 Not Found')
    except Exception:
        reply(writer, '403 Forbidden', page('<p>Unable to verify admin access or complete the request. <a href="/">Return to VPN</a></p>'), cookie(COOKIE, '', 0))
    finally:
        writer.close()


async def main():
    if len(os.environ['RELAY_KEY']) < 40 or not os.environ['CC_PUBLISHABLE_KEY']:
        raise ValueError('Incomplete configuration')
    db = database(os.environ['VPN_DB'])
    bind = os.environ.get('BIND', '127.0.0.1')
    async def serve(callback, port):
        slots = asyncio.Semaphore(192)
        async def accept(reader, writer):
            if slots.locked():
                writer.close()
                return
            async with slots:
                await callback(db, reader, writer)
        server = await asyncio.start_server(accept, bind, port, limit=16384)
        async with server:
            await server.serve_forever()
    await asyncio.gather(serve(portal, 18743), serve(proxy, 18744))


if __name__ == '__main__':
    asyncio.run(main())
