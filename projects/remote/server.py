"""Cozy Remote: authenticated browser console gateway for private Tailscale machines."""

from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass, field
import hashlib
import hmac
import html
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sys
import time
from typing import Any
import urllib.error
import urllib.parse as url
import urllib.request as http_req
from uuid import UUID

MACHINE_ID_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,39}$')
HEADER_NAME_RE = re.compile(r'^[a-z0-9-]+$')
SAFE_QUERY_RE = re.compile(r'^[A-Za-z0-9_=&.%-]{0,256}$')
FLOW_TTL = 600
MAX_HEADER_BYTES = 32768
MAX_FORM_BYTES = 1024
MAX_CONCURRENT_CONNS = 256
HOP_BY_HOP = frozenset({
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailers',
    'upgrade',
})
STRIP_REQUEST_HEADERS = HOP_BY_HOP | frozenset({'cookie', 'authorization', 'host', 'origin'})
STRIP_RESPONSE_HEADERS = HOP_BY_HOP | frozenset({
    'set-cookie',
    'x-frame-options',
    'content-security-policy',
    'content-security-policy-report-only',
})

TEMPLATE_DIR = Path(__file__).resolve().parent


class NoRedirect(http_req.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


@dataclass(frozen=True)
class Machine:
    id: str
    name: str
    description: str
    host: str
    port: int
    allowed_emails: frozenset[str]
    allowed_user_ids: frozenset[str]
    query: str = 'autoconnect=true&resize=scale'

    def permits(self, user_id: str, email: str) -> bool:
        norm_email = email.strip().lower()
        norm_uid = str(UUID(user_id))
        if self.allowed_emails and norm_email not in self.allowed_emails:
            return False
        if self.allowed_user_ids and norm_uid not in self.allowed_user_ids:
            return False
        return bool(self.allowed_emails or self.allowed_user_ids)


@dataclass
class Session:
    user_id: str
    email: str
    access_token: str
    refresh_token: str
    expires_at: float
    last_verified: float
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


@dataclass(frozen=True)
class Config:
    origin: str
    origin_host: str
    secure_cookies: bool
    supabase_url: str
    supabase_publishable_key: str
    machines: dict[str, Machine]
    bind: str = '0.0.0.0'
    port: int = 8080
    recheck_seconds: float = 30.0


def parse_machines(raw: str) -> dict[str, Machine]:
    data = json.loads(raw)
    if not isinstance(data, list) or not data:
        raise ValueError('REMOTE_MACHINES must be a non-empty JSON array')
    machines: dict[str, Machine] = {}
    for entry in data:
        if not isinstance(entry, dict):
            raise ValueError('Each machine entry must be an object')
        mid = str(entry.get('id', '')).strip()
        if not MACHINE_ID_RE.fullmatch(mid) or mid in machines:
            raise ValueError(f'Invalid or duplicate machine id: {mid!r}')
        name = str(entry.get('name', '')).strip()
        if not name or len(name) > 80:
            raise ValueError(f'Invalid machine name for {mid!r}')
        description = str(entry.get('description', '')).strip()
        if len(description) > 200:
            raise ValueError(f'Description too long for {mid!r}')
        target = str(entry.get('target', '')).strip()
        parsed = url.urlsplit(target)
        if (
            parsed.scheme != 'http'
            or not parsed.hostname
            or parsed.port is None
            or parsed.username is not None
            or parsed.password is not None
            or parsed.path not in ('', '/')
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError(f'Invalid target URL for {mid!r}')
        raw_emails = entry.get('allowed_emails') or []
        raw_uids = entry.get('allowed_user_ids') or []
        if not isinstance(raw_emails, list) or not isinstance(raw_uids, list):
            raise ValueError(f'Allowlists must be arrays for {mid!r}')
        emails: set[str] = set()
        for em in raw_emails:
            cleaned = str(em).strip().lower()
            if not cleaned.isascii() or '@' not in cleaned or any(c.isspace() for c in cleaned):
                raise ValueError(f'Invalid allowed email for {mid!r}')
            emails.add(cleaned)
        uids = {str(UUID(str(uid).strip())) for uid in raw_uids}
        if not emails and not uids:
            raise ValueError(f'Machine {mid!r} must define allowed_emails or allowed_user_ids')
        query = str(entry.get('query', 'autoconnect=true&resize=scale')).strip().lstrip('?')
        if not SAFE_QUERY_RE.fullmatch(query):
            raise ValueError(f'Invalid query string for {mid!r}')
        machines[mid] = Machine(
            id=mid,
            name=name,
            description=description,
            host=parsed.hostname,
            port=parsed.port,
            allowed_emails=frozenset(emails),
            allowed_user_ids=frozenset(uids),
            query=query,
        )
    return machines


def load_config(environ: dict[str, str] | None = None) -> Config:
    env = os.environ if environ is None else environ
    origin = env.get('REMOTE_ORIGIN', 'https://remote.cozycommons.dev').strip().rstrip('/')
    parsed_origin = url.urlsplit(origin)
    if (
        parsed_origin.scheme not in ('http', 'https')
        or not parsed_origin.netloc
        or parsed_origin.path
        or parsed_origin.query
        or parsed_origin.fragment
    ):
        raise ValueError('REMOTE_ORIGIN must be an http(s) origin without a path')
    supabase_url = env.get('SUPABASE_URL', '').strip().rstrip('/')
    parsed_sb = url.urlsplit(supabase_url)
    if parsed_sb.scheme not in ('http', 'https') or not parsed_sb.netloc or parsed_sb.path:
        raise ValueError('SUPABASE_URL must be a valid origin')
    publishable_key = env.get('SUPABASE_PUBLISHABLE_KEY', '').strip()
    if not publishable_key:
        raise ValueError('SUPABASE_PUBLISHABLE_KEY is required')
    machines = parse_machines(env.get('REMOTE_MACHINES', ''))
    bind = env.get('BIND', '0.0.0.0').strip() or '0.0.0.0'
    port = int(env.get('PORT', '8080'))
    recheck = float(env.get('SESSION_RECHECK_SECONDS', '30'))
    return Config(
        origin=origin,
        origin_host=parsed_origin.netloc.lower(),
        secure_cookies=parsed_origin.scheme == 'https',
        supabase_url=supabase_url,
        supabase_publishable_key=publishable_key,
        machines=machines,
        bind=bind,
        port=port,
        recheck_seconds=max(5.0, recheck),
    )


def log_event(event: str, **fields: Any) -> None:
    payload = {'ts': int(time.time()), 'event': event, **fields}
    print(json.dumps(payload, separators=(',', ':')), file=sys.stderr, flush=True)


def set_nodelay(writer: asyncio.StreamWriter) -> None:
    sock = writer.get_extra_info('socket')
    if sock is not None:
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass


def safe_next_path(value: str) -> str:
    if not value or len(value) > 256 or not value.startswith('/') or value.startswith('//'):
        return '/'
    parsed = url.urlsplit(value)
    if parsed.scheme or parsed.netloc:
        return '/'
    if parsed.path == '/' or re.fullmatch(r'/m/[a-z0-9][a-z0-9-]{0,39}', parsed.path):
        return parsed.path
    return '/'


class SupabaseClient:
    def __init__(self, base_url: str, publishable_key: str) -> None:
        self.base_url = base_url.rstrip('/')
        self.publishable_key = publishable_key
        self._opener = http_req.build_opener(http_req.ProxyHandler({}), NoRedirect())

    def _request(self, path: str, headers: dict[str, str], payload: dict[str, Any] | None = None) -> dict[str, Any]:
        req = http_req.Request(self.base_url + path, headers={'apikey': self.publishable_key, **headers})
        if payload is not None:
            req.add_header('Content-Type', 'application/json')
            req.data = json.dumps(payload).encode('utf-8')
        try:
            with self._opener.open(req, timeout=8) as resp:
                if resp.status != 200:
                    raise PermissionError(f'supabase status {resp.status}')
                data = json.loads(resp.read(65536))
                if not isinstance(data, dict):
                    raise PermissionError('invalid supabase payload')
                return data
        except urllib.error.HTTPError as exc:
            if exc.code in (400, 401, 403, 422):
                raise PermissionError(f'supabase rejected ({exc.code})') from None
            raise RuntimeError(f'supabase error ({exc.code})') from None

    def exchange_pkce(self, auth_code: str, code_verifier: str) -> dict[str, Any]:
        return self._request(
            '/auth/v1/token?grant_type=pkce',
            {},
            {'auth_code': auth_code, 'code_verifier': code_verifier},
        )

    def refresh_session(self, refresh_token: str) -> dict[str, Any]:
        return self._request(
            '/auth/v1/token?grant_type=refresh_token',
            {},
            {'refresh_token': refresh_token},
        )

    def get_user(self, access_token: str) -> tuple[str, str]:
        data = self._request('/auth/v1/user', {'Authorization': f'Bearer {access_token}'})
        if data.get('is_anonymous') or not data.get('email_confirmed_at'):
            raise PermissionError('unconfirmed or anonymous user')
        email = str(data.get('email') or '').strip().lower()
        uid = str(UUID(str(data.get('id') or '')))
        if not email or '@' not in email:
            raise PermissionError('missing verified email')
        return uid, email


async def read_http_request(
    reader: asyncio.StreamReader,
) -> tuple[str, str, str, list[tuple[str, str]], dict[str, str]]:
    raw = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 10)
    if len(raw) > MAX_HEADER_BYTES:
        raise ValueError('headers too large')
    lines = raw[:-4].decode('latin1').split('\r\n')
    parts = lines[0].split(' ')
    if len(parts) != 3:
        raise ValueError('malformed request line')
    method, target, version = parts
    if version not in ('HTTP/1.1', 'HTTP/1.0'):
        raise ValueError('unsupported http version')
    raw_headers: list[tuple[str, str]] = []
    fields: dict[str, str] = {}
    for line in lines[1:]:
        if ':' not in line:
            raise ValueError('malformed header')
        name, value = line.split(':', 1)
        lname = name.strip().lower()
        if not HEADER_NAME_RE.fullmatch(lname):
            raise ValueError('invalid header name')
        val = value.strip()
        raw_headers.append((name.strip(), val))
        if lname in fields:
            fields[lname] = fields[lname] + ('; ' if lname == 'cookie' else ', ') + val
        else:
            fields[lname] = val
    return method, target, version, raw_headers, fields


async def probe_tcp(host: str, port: int, timeout: float = 1.5) -> bool:
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout)
    except Exception:
        return False
    writer.close()
    try:
        await writer.wait_closed()
    except Exception:
        pass
    return True


async def splice_half(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while True:
            chunk = await reader.read(65536)
            if not chunk:
                break
            writer.write(chunk)
            await writer.drain()
    except (ConnectionError, OSError, asyncio.CancelledError):
        pass
    finally:
        try:
            if writer.can_write_eof():
                writer.write_eof()
        except Exception:
            pass


class RemoteGateway:
    def __init__(
        self,
        config: Config,
        supabase: SupabaseClient | None = None,
        clock: Any = time.time,
        probe: Any = probe_tcp,
    ) -> None:
        self.config = config
        self.supabase = supabase or SupabaseClient(config.supabase_url, config.supabase_publishable_key)
        self.clock = clock
        self.probe = probe
        self.flow_key = secrets.token_bytes(32)
        self.sessions: dict[str, Session] = {}
        self.used_flows: dict[str, float] = {}
        self.active_tunnels: dict[str, set[asyncio.Task[Any]]] = {}
        prefix = '__Host-remote-' if config.secure_cookies else 'cc-remote-'
        self.session_cookie = prefix + 'session'
        self.flow_cookie = prefix + 'flow'
        self.active_cookie = prefix + 'active'
        self._page_tpl = (TEMPLATE_DIR / 'page.html').read_text(encoding='utf-8')
        self._console_tpl = (TEMPLATE_DIR / 'console.html').read_text(encoding='utf-8')

    def _cookie_header(self, name: str, value: str, max_age: int) -> str:
        secure = '; Secure' if self.config.secure_cookies else ''
        return f'Set-Cookie: {name}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}\r\n'

    def _flow_sig(self, payload: str) -> str:
        return hmac.new(self.flow_key, payload.encode('ascii'), 'sha256').hexdigest()

    def _prune_state(self) -> None:
        now = self.clock()
        for sid, sess in list(self.sessions.items()):
            if sess.expires_at + 3600 < now and not sess.refresh_token:
                self._revoke_session(sid)
        for sig, exp in list(self.used_flows.items()):
            if exp <= now:
                self.used_flows.pop(sig, None)

    def _revoke_session(self, sid: str) -> None:
        self.sessions.pop(sid, None)
        for task in list(self.active_tunnels.pop(sid, ())):
            task.cancel()

    def _permitted_machines(self, session: Session) -> list[Machine]:
        return [m for m in self.config.machines.values() if m.permits(session.user_id, session.email)]

    def _get_permitted_machine(self, session: Session, machine_id: str) -> Machine | None:
        machine = self.config.machines.get(machine_id)
        if machine is None or not machine.permits(session.user_id, session.email):
            return None
        return machine

    async def _verify_session(self, sid: str) -> Session | None:
        session = self.sessions.get(sid)
        if session is None:
            return None
        now = self.clock()
        needs_refresh = bool(session.refresh_token) and session.expires_at - now <= 60
        needs_recheck = now - session.last_verified >= self.config.recheck_seconds
        if not needs_refresh and not needs_recheck:
            return session
        async with session.lock:
            if sid not in self.sessions:
                return None
            now = self.clock()
            if (
                not (session.refresh_token and session.expires_at - now <= 60)
                and now - session.last_verified < self.config.recheck_seconds
            ):
                return session
            try:
                if session.refresh_token and session.expires_at - now <= 60:
                    refreshed = await asyncio.to_thread(self.supabase.refresh_session, session.refresh_token)
                    session.access_token = str(refreshed['access_token'])
                    if refreshed.get('refresh_token'):
                        session.refresh_token = str(refreshed['refresh_token'])
                    session.expires_at = now + max(60, int(refreshed.get('expires_in', 3600)))
                elif session.expires_at <= now:
                    raise PermissionError('session expired')
                uid, email = await asyncio.to_thread(self.supabase.get_user, session.access_token)
                if uid != session.user_id:
                    raise PermissionError('user mismatch')
                session.email = email
                session.last_verified = self.clock()
                return session
            except PermissionError:
                self._revoke_session(sid)
                return None
            except Exception:
                return None

    def _reply(
        self,
        writer: asyncio.StreamWriter,
        status: str,
        body: str = '',
        extra: str = '',
        mime: str = 'text/html',
        csp: str | None = None,
    ) -> None:
        data = body.encode('utf-8')
        default_csp = (
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; "
            f"base-uri 'none'; form-action 'self' {self.config.supabase_url} https://accounts.google.com"
        )
        policy = default_csp if csp is None else csp
        headers = (
            f'HTTP/1.1 {status}\r\n'
            'Connection: close\r\n'
            f'Content-Length: {len(data)}\r\n'
            f'Content-Type: {mime}; charset=utf-8\r\n'
            'Cache-Control: private, no-store\r\n'
            'Referrer-Policy: same-origin\r\n'
            'X-Content-Type-Options: nosniff\r\n'
            f'Content-Security-Policy: {policy}\r\n'
            + extra
            + '\r\n'
        )
        writer.write(headers.encode('ascii') + data)

    def _redirect(self, writer: asyncio.StreamWriter, location: str, extra: str = '') -> None:
        self._reply(writer, '303 See Other', '', extra=f'Location: {location}\r\n' + extra)

    def _render_page(self, content: str, subtitle: str = 'Private consoles') -> str:
        return (
            self._page_tpl
            .replace('<!--SUBTITLE-->', html.escape(subtitle))
            .replace('<!--CONTENT-->', content)
        )

    def _render_sign_in(self, next_path: str = '/', error: str = '') -> str:
        err_html = f'<p class="error">{html.escape(error)}</p>' if error else ''
        next_input = (
            f'<input type="hidden" name="next" value="{html.escape(next_path)}">'
            if next_path != '/'
            else ''
        )
        return self._render_page(
            f'''<section>{err_html}<h2>Sign in to view your machines</h2>
            <p>Access is restricted per machine using your Cozy Commons account.</p>
            <form method="post" action="/login">{next_input}
            <button type="submit">Sign in with Google</button></form></section>'''
        )

    async def _render_dashboard(self, session: Session) -> str:
        permitted = self._permitted_machines(session)
        if not permitted:
            return self._render_page(
                f'''<section><h2>No machines assigned</h2>
                <p>Signed in as <b>{html.escape(session.email)}</b>, which does not currently have access to any remote machines.</p>
                <form method="post" action="/logout"><button class="quiet" type="submit">Sign out</button></form></section>''',
                subtitle=session.email,
            )
        statuses = await asyncio.gather(*(self.probe(m.host, m.port) for m in permitted))
        rows = []
        for machine, online in zip(permitted, statuses):
            badge = '<span class="pill online">Online</span>' if online else '<span class="pill offline">Offline</span>'
            desc = f'<small>{html.escape(machine.description)}</small>' if machine.description else ''
            rows.append(
                f'''<li><span><b>{html.escape(machine.name)}</b>{badge}{desc}</span>
                <a class="button" href="/m/{html.escape(machine.id)}">Open console</a></li>'''
            )
        return self._render_page(
            f'''<section><h2>Machines</h2>
            <ul class="machines">{''.join(rows)}</ul></section>
            <form method="post" action="/logout"><button class="quiet" type="submit">Sign out</button></form>''',
            subtitle=session.email,
        )

    def _render_console(self, machine: Machine, online: bool, nonce: str) -> str:
        src = f'/console/{machine.id}/'
        if machine.query:
            src += '?' + machine.query
        status_class = 'online' if online else 'offline'
        status_label = 'Online' if online else 'Offline'
        return (
            self._console_tpl
            .replace('__NONCE__', nonce)
            .replace('__MACHINE_NAME__', html.escape(machine.name))
            .replace('__STATUS_CLASS__', status_class)
            .replace('__STATUS_LABEL__', status_label)
            .replace('__IFRAME_SRC__', html.escape(src, quote=True))
        )

    async def _proxy_http(
        self,
        machine: Machine,
        method: str,
        upstream_path: str,
        raw_headers: list[tuple[str, str]],
        fields: dict[str, str],
        client_reader: asyncio.StreamReader,
        client_writer: asyncio.StreamWriter,
        extra_set_cookies: str = '',
    ) -> None:
        content_len = 0
        if 'content-length' in fields:
            content_len = int(fields['content-length'])
            if content_len < 0 or content_len > 10 * 1024 * 1024:
                self._reply(client_writer, '413 Payload Too Large')
                return
        body = await asyncio.wait_for(client_reader.readexactly(content_len), 15) if content_len else b''
        try:
            up_reader, up_writer = await asyncio.wait_for(
                asyncio.open_connection(machine.host, machine.port), 6
            )
        except Exception:
            self._reply(client_writer, '502 Bad Gateway', self._render_page(
                f'<section><h2>{html.escape(machine.name)} is unreachable</h2>'
                '<p>Could not connect to the machine console over Tailscale.</p>'
                '<p><a href="/">Back to machines</a></p></section>'
            ))
            return
        try:
            req_lines = [f'{method} {upstream_path} HTTP/1.1', f'Host: {machine.host}:{machine.port}', 'Connection: close']
            for name, val in raw_headers:
                if name.lower() in STRIP_REQUEST_HEADERS:
                    continue
                req_lines.append(f'{name}: {val}')
            up_writer.write(('\r\n'.join(req_lines) + '\r\n\r\n').encode('latin1') + body)
            await up_writer.drain()

            raw_head = await asyncio.wait_for(up_reader.readuntil(b'\r\n\r\n'), 15)
            lines = raw_head[:-4].decode('latin1').split('\r\n')
            status_line = lines[0]
            out_headers = [status_line, 'Connection: close', "Content-Security-Policy: frame-ancestors 'self'"]
            for line in lines[1:]:
                if ':' not in line:
                    continue
                name, val = line.split(':', 1)
                lname = name.strip().lower()
                if lname in STRIP_RESPONSE_HEADERS:
                    continue
                val = val.strip()
                if lname == 'location':
                    up_origin = f'http://{machine.host}:{machine.port}'
                    if val.startswith(up_origin + '/'):
                        val = f'/console/{machine.id}' + val[len(up_origin):]
                    elif val.startswith('/'):
                        val = f'/console/{machine.id}{val}'
                out_headers.append(f'{name.strip()}: {val}')
            header_blob = '\r\n'.join(out_headers) + '\r\n' + extra_set_cookies + '\r\n'
            client_writer.write(header_blob.encode('latin1'))
            await client_writer.drain()
            while True:
                chunk = await up_reader.read(65536)
                if not chunk:
                    break
                client_writer.write(chunk)
                await client_writer.drain()
        except Exception:
            pass
        finally:
            up_writer.close()

    async def _proxy_websocket(
        self,
        sid: str,
        machine: Machine,
        upstream_path: str,
        raw_headers: list[tuple[str, str]],
        client_reader: asyncio.StreamReader,
        client_writer: asyncio.StreamWriter,
    ) -> None:
        try:
            up_reader, up_writer = await asyncio.wait_for(
                asyncio.open_connection(machine.host, machine.port), 6
            )
        except Exception:
            self._reply(client_writer, '502 Bad Gateway', 'Upstream unavailable', mime='text/plain')
            return
        set_nodelay(client_writer)
        set_nodelay(up_writer)
        task = asyncio.current_task()
        if task is not None:
            self.active_tunnels.setdefault(sid, set()).add(task)
        log_event('ws_open', machine=machine.id)
        try:
            req_lines = [
                f'GET {upstream_path} HTTP/1.1',
                f'Host: {machine.host}:{machine.port}',
                f'Origin: http://{machine.host}:{machine.port}',
                'Connection: Upgrade',
                'Upgrade: websocket',
            ]
            for name, val in raw_headers:
                if name.lower().startswith('sec-websocket-'):
                    req_lines.append(f'{name}: {val}')
            up_writer.write(('\r\n'.join(req_lines) + '\r\n\r\n').encode('latin1'))
            await up_writer.drain()

            raw_head = await asyncio.wait_for(up_reader.readuntil(b'\r\n\r\n'), 10)
            lines = raw_head[:-4].decode('latin1').split('\r\n')
            if not lines[0].startswith('HTTP/1.1 101'):
                self._reply(client_writer, '502 Bad Gateway', 'Upstream rejected upgrade', mime='text/plain')
                return
            out_lines = [lines[0]]
            for line in lines[1:]:
                if ':' not in line:
                    continue
                name, _ = line.split(':', 1)
                if name.strip().lower() == 'set-cookie':
                    continue
                out_lines.append(line)
            client_writer.write(('\r\n'.join(out_lines) + '\r\n\r\n').encode('latin1'))
            await client_writer.drain()

            async def monitor_session() -> None:
                while True:
                    await asyncio.sleep(self.config.recheck_seconds)
                    sess = await self._verify_session(sid)
                    if sess is None or self._get_permitted_machine(sess, machine.id) is None:
                        return

            jobs = [
                asyncio.create_task(splice_half(client_reader, up_writer)),
                asyncio.create_task(splice_half(up_reader, client_writer)),
                asyncio.create_task(monitor_session()),
            ]
            try:
                await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for job in jobs:
                    job.cancel()
                await asyncio.gather(*jobs, return_exceptions=True)
        except asyncio.CancelledError:
            pass
        finally:
            if task is not None and sid in self.active_tunnels:
                self.active_tunnels[sid].discard(task)
                if not self.active_tunnels[sid]:
                    self.active_tunnels.pop(sid, None)
            up_writer.close()
            log_event('ws_close', machine=machine.id)

    async def handle_connection(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            method, target, _, raw_headers, fields = await read_http_request(reader)
            route = url.urlsplit(target)
            path = route.path or '/'

            if method == 'GET' and path == '/healthz':
                self._reply(writer, '200 OK', '{"ok":true}', mime='application/json')
                return

            host = fields.get('host', '').lower()
            if host != self.config.origin_host:
                self._reply(writer, '400 Bad Request', 'Invalid host', mime='text/plain')
                return

            self._prune_state()
            cookies = SimpleCookie()
            if 'cookie' in fields:
                cookies.load(fields['cookie'])

            is_ws = (
                method == 'GET'
                and 'upgrade' in fields.get('connection', '').lower()
                and fields.get('upgrade', '').lower() == 'websocket'
            )

            if method == 'POST' and path in ('/login', '/logout'):
                if fields.get('origin', '').rstrip('/') != self.config.origin:
                    self._reply(writer, '403 Forbidden', 'Invalid origin', mime='text/plain')
                    return
                ctype = fields.get('content-type', '').split(';', 1)[0].strip().lower()
                if ctype and ctype != 'application/x-www-form-urlencoded':
                    self._reply(writer, '400 Bad Request', 'Invalid content type', mime='text/plain')
                    return
                size = int(fields.get('content-length', '0'))
                if not 0 <= size <= MAX_FORM_BYTES:
                    self._reply(writer, '400 Bad Request', 'Invalid body length', mime='text/plain')
                    return
                raw_body = await asyncio.wait_for(reader.readexactly(size), 5) if size else b''
                form = url.parse_qs(raw_body.decode('utf-8'), max_num_fields=4)

                if path == '/logout':
                    sid = cookies[self.session_cookie].value if self.session_cookie in cookies else ''
                    if sid:
                        self._revoke_session(sid)
                        log_event('sign_out')
                    self._redirect(
                        writer,
                        '/',
                        self._cookie_header(self.session_cookie, '', 0)
                        + self._cookie_header(self.active_cookie, '', 0),
                    )
                    return

                verifier = secrets.token_urlsafe(48)
                next_path = safe_next_path(form.get('next', ['/'])[0])
                next_b64 = base64.urlsafe_b64encode(next_path.encode('ascii')).decode('ascii').rstrip('=')
                payload = f'{int(self.clock()) + FLOW_TTL}.{verifier}.{next_b64}'
                flow = f'{payload}.{self._flow_sig(payload)}'
                challenge = (
                    base64.urlsafe_b64encode(hashlib.sha256(verifier.encode('ascii')).digest())
                    .decode('ascii')
                    .rstrip('=')
                )
                query = url.urlencode({
                    'provider': 'google',
                    'redirect_to': self.config.origin + '/callback',
                    'code_challenge': challenge,
                    'code_challenge_method': 's256',
                })
                self._redirect(
                    writer,
                    f'{self.config.supabase_url}/auth/v1/authorize?{query}',
                    self._cookie_header(self.flow_cookie, flow, FLOW_TTL),
                )
                return

            if method == 'GET' and path == '/callback':
                clear_flow = self._cookie_header(self.flow_cookie, '', 0)
                if self.flow_cookie not in cookies:
                    self._reply(writer, '403 Forbidden', self._render_sign_in(error='Sign-in expired. Try again.'), clear_flow)
                    return
                try:
                    payload, sig = cookies[self.flow_cookie].value.rsplit('.', 1)
                    if not hmac.compare_digest(sig, self._flow_sig(payload)):
                        raise PermissionError('bad flow signature')
                    exp_s, verifier, next_b64 = payload.split('.', 2)
                    expiry = int(exp_s)
                    now = self.clock()
                    if expiry <= now or sig in self.used_flows:
                        raise PermissionError('flow expired or replayed')
                    qs = url.parse_qs(route.query, max_num_fields=12)
                    code = qs.get('code', [''])[0]
                    if not code:
                        raise PermissionError('missing code')
                    result = await asyncio.to_thread(self.supabase.exchange_pkce, code, verifier)
                    access_token = str(result['access_token'])
                    refresh_token = str(result.get('refresh_token') or '')
                    expires_in = max(60, int(result.get('expires_in', 3600)))
                    uid, email = await asyncio.to_thread(self.supabase.get_user, access_token)
                    if sig in self.used_flows or expiry <= self.clock():
                        raise PermissionError('flow replayed')
                    self.used_flows[sig] = float(expiry)
                    sid = secrets.token_urlsafe(32)
                    now = self.clock()
                    self.sessions[sid] = Session(
                        user_id=uid,
                        email=email,
                        access_token=access_token,
                        refresh_token=refresh_token,
                        expires_at=now + expires_in,
                        last_verified=now,
                    )
                    padded = next_b64 + '=' * (-len(next_b64) % 4)
                    next_path = safe_next_path(base64.urlsafe_b64decode(padded.encode('ascii')).decode('ascii'))
                    log_event('sign_in', user_id=uid)
                    self._redirect(
                        writer,
                        next_path,
                        self._cookie_header(self.session_cookie, sid, 7 * 86400) + clear_flow,
                    )
                except Exception:
                    self._reply(
                        writer,
                        '403 Forbidden',
                        self._render_sign_in(error='Unable to complete sign-in. Please try again.'),
                        clear_flow,
                    )
                return

            sid = cookies[self.session_cookie].value if self.session_cookie in cookies else ''
            session = await self._verify_session(sid) if sid else None

            if session is None:
                clear = self._cookie_header(self.session_cookie, '', 0) if sid else ''
                if is_ws or path.startswith('/console/') or path == '/websockify':
                    self._reply(writer, '401 Unauthorized', 'Authentication required', clear, mime='text/plain')
                    return
                if method == 'GET' and (path == '/' or path.startswith('/m/')):
                    self._reply(writer, '200 OK', self._render_sign_in(next_path=safe_next_path(path)), clear)
                    return
                self._reply(writer, '401 Unauthorized', 'Authentication required', clear, mime='text/plain')
                return

            if method == 'GET' and path == '/':
                body = await self._render_dashboard(session)
                self._reply(writer, '200 OK', body)
                return

            if method == 'GET' and path.startswith('/m/'):
                mid = path[3:].strip('/')
                machine = self._get_permitted_machine(session, mid)
                if machine is None:
                    self._reply(
                        writer,
                        '403 Forbidden',
                        self._render_page(
                            '<section><h2>Access denied</h2>'
                            '<p>Your account is not permitted to access this machine.</p>'
                            '<p><a href="/">Back to machines</a></p></section>',
                            subtitle=session.email,
                        ),
                    )
                    return
                online = await self.probe(machine.host, machine.port)
                nonce = secrets.token_urlsafe(16)
                csp = (
                    "default-src 'none'; style-src 'unsafe-inline'; "
                    f"script-src 'nonce-{nonce}'; frame-src 'self'; "
                    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
                )
                self._reply(
                    writer,
                    '200 OK',
                    self._render_console(machine, online, nonce),
                    extra=self._cookie_header(self.active_cookie, machine.id, 3600),
                    csp=csp,
                )
                return

            if path == '/websockify' and is_ws:
                if fields.get('origin', '').rstrip('/') != self.config.origin:
                    self._reply(writer, '403 Forbidden', 'Invalid origin', mime='text/plain')
                    return
                active_id = cookies[self.active_cookie].value if self.active_cookie in cookies else ''
                machine = self._get_permitted_machine(session, active_id)
                if machine is None:
                    self._reply(writer, '403 Forbidden', 'Forbidden', mime='text/plain')
                    return
                up_path = '/websockify' + (f'?{route.query}' if route.query else '')
                await self._proxy_websocket(sid, machine, up_path, raw_headers, reader, writer)
                return

            if path.startswith('/console/'):
                rest = path[len('/console/'):]
                mid, sep, tail = rest.partition('/')
                machine = self._get_permitted_machine(session, mid)
                if machine is None:
                    self._reply(writer, '403 Forbidden', 'Forbidden', mime='text/plain')
                    return
                if not sep:
                    dest = f'/console/{machine.id}/' + (f'?{route.query}' if route.query else '')
                    self._redirect(writer, dest)
                    return
                up_path = '/' + tail + (f'?{route.query}' if route.query else '')
                if is_ws:
                    if fields.get('origin', '').rstrip('/') != self.config.origin:
                        self._reply(writer, '403 Forbidden', 'Invalid origin', mime='text/plain')
                        return
                    await self._proxy_websocket(sid, machine, up_path, raw_headers, reader, writer)
                    return
                if method not in ('GET', 'HEAD', 'POST'):
                    self._reply(writer, '405 Method Not Allowed', 'Method not allowed', mime='text/plain')
                    return
                extra_cookie = (
                    self._cookie_header(self.active_cookie, machine.id, 3600)
                    if tail == ''
                    else ''
                )
                await self._proxy_http(
                    machine, method, up_path, raw_headers, fields, reader, writer, extra_cookie
                )
                return

            self._reply(writer, '404 Not Found', self._render_page('<section><h2>Not found</h2><p><a href="/">Back to machines</a></p></section>', subtitle=session.email))
        except Exception:
            try:
                self._reply(writer, '400 Bad Request', 'Bad request', mime='text/plain')
            except Exception:
                pass
        finally:
            try:
                await writer.drain()
            except Exception:
                pass
            writer.close()


async def serve(config: Config) -> None:
    gateway = RemoteGateway(config)
    slots = asyncio.Semaphore(MAX_CONCURRENT_CONNS)

    async def accept(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        if slots.locked():
            writer.close()
            return
        async with slots:
            await gateway.handle_connection(reader, writer)

    server = await asyncio.start_server(accept, config.bind, config.port, limit=65536)
    log_event('startup', bind=config.bind, port=config.port, machines=sorted(config.machines))
    async with server:
        await server.serve_forever()


def main() -> None:
    config = load_config()
    asyncio.run(serve(config))


if __name__ == '__main__':
    main()
