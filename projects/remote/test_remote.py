import asyncio
import json
from pathlib import Path
import sys
import unittest
import urllib.parse as url

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server as remote


OWNER_UID = '51b9ec82-a8a8-4ca8-8a4a-764fc437112b'
OTHER_UID = '22222222-2222-4222-8222-222222222222'
OWNER_EMAIL = 'owner@example.com'
OTHER_EMAIL = 'other@example.com'


class FakeSupabase:
    def __init__(self) -> None:
        self.tokens: dict[str, tuple[str, str]] = {}
        self.refresh_map: dict[str, tuple[str, str, int]] = {}
        self.next_user = (OWNER_UID, OWNER_EMAIL)
        self.exchange_calls = 0
        self.refresh_calls = 0

    def exchange_pkce(self, auth_code: str, code_verifier: str) -> dict[str, object]:
        self.exchange_calls += 1
        if auth_code != 'good-code' or len(code_verifier) < 20:
            raise PermissionError('bad code')
        token = f'access-{self.exchange_calls}'
        refresh = f'refresh-{self.exchange_calls}'
        self.tokens[token] = self.next_user
        self.refresh_map[refresh] = (f'access-refreshed-{self.exchange_calls}', f'refresh-next-{self.exchange_calls}', 3600)
        return {'access_token': token, 'refresh_token': refresh, 'expires_in': 3600}

    def refresh_session(self, refresh_token: str) -> dict[str, object]:
        self.refresh_calls += 1
        if refresh_token not in self.refresh_map:
            raise PermissionError('invalid refresh')
        new_access, new_refresh, ttl = self.refresh_map[refresh_token]
        self.tokens[new_access] = self.next_user
        return {'access_token': new_access, 'refresh_token': new_refresh, 'expires_in': ttl}

    def get_user(self, access_token: str) -> tuple[str, str]:
        if access_token not in self.tokens:
            raise PermissionError('revoked token')
        return self.tokens[access_token]


async def raw_request(
    host: str,
    port: int,
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
    body: bytes = b'',
) -> tuple[int, dict[str, list[str]], bytes]:
    reader, writer = await asyncio.open_connection(host, port)
    try:
        hdrs = {'Host': 'remote.test', 'Connection': 'close', **(headers or {})}
        if body:
            hdrs.setdefault('Content-Length', str(len(body)))
        lines = [f'{method} {path} HTTP/1.1'] + [f'{k}: {v}' for k, v in hdrs.items()]
        writer.write(('\r\n'.join(lines) + '\r\n\r\n').encode('latin1') + body)
        await writer.drain()
        raw_head = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 5)
        head_lines = raw_head[:-4].decode('latin1').split('\r\n')
        status = int(head_lines[0].split(' ', 2)[1])
        resp_headers: dict[str, list[str]] = {}
        for line in head_lines[1:]:
            if ':' in line:
                k, v = line.split(':', 1)
                resp_headers.setdefault(k.strip().lower(), []).append(v.strip())
        resp_body = await asyncio.wait_for(reader.read(), 5)
        return status, resp_headers, resp_body
    finally:
        writer.close()


def extract_cookies(headers: dict[str, list[str]]) -> dict[str, str]:
    out: dict[str, str] = {}
    for val in headers.get('set-cookie', []):
        pair = val.split(';', 1)[0]
        if '=' in pair:
            k, v = pair.split('=', 1)
            if v:
                out[k.strip()] = v.strip()
            else:
                out.pop(k.strip(), None)
    return out


def cookie_header(jar: dict[str, str]) -> str:
    return '; '.join(f'{k}={v}' for k, v in jar.items())


class ConfigValidationTests(unittest.TestCase):
    def test_requires_non_empty_allowlist(self) -> None:
        raw = json.dumps([{
            'id': 'win-vm',
            'name': 'Windows VM',
            'target': 'http://127.0.0.1:8006',
            'allowed_emails': [],
        }])
        with self.assertRaises(ValueError):
            remote.parse_machines(raw)

    def test_rejects_bad_target_and_duplicate_id(self) -> None:
        with self.assertRaises(ValueError):
            remote.parse_machines(json.dumps([{
                'id': 'win-vm',
                'name': 'Windows VM',
                'target': 'https://127.0.0.1:8006/path',
                'allowed_emails': [OWNER_EMAIL],
            }]))
        with self.assertRaises(ValueError):
            remote.parse_machines(json.dumps([
                {'id': 'win-vm', 'name': 'A', 'target': 'http://127.0.0.1:8006', 'allowed_emails': [OWNER_EMAIL]},
                {'id': 'win-vm', 'name': 'B', 'target': 'http://127.0.0.1:8007', 'allowed_emails': [OWNER_EMAIL]},
            ]))

    def test_machine_permits_both_email_and_uuid_when_pinned(self) -> None:
        machines = remote.parse_machines(json.dumps([{
            'id': 'win-vm',
            'name': 'Windows VM',
            'target': 'http://127.0.0.1:8006',
            'allowed_emails': [OWNER_EMAIL.upper()],
            'allowed_user_ids': [OWNER_UID],
        }]))
        m = machines['win-vm']
        self.assertTrue(m.permits(OWNER_UID, OWNER_EMAIL))
        self.assertFalse(m.permits(OTHER_UID, OWNER_EMAIL))
        self.assertFalse(m.permits(OWNER_UID, OTHER_EMAIL))


class GatewayIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.seen_upstream_headers: list[dict[str, str]] = []
        self.seen_ws_paths: list[str] = []

        async def handle_upstream(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                method, target, _, _, fields = await remote.read_http_request(reader)
                self.seen_upstream_headers.append(fields)
                if fields.get('upgrade', '').lower() == 'websocket':
                    self.seen_ws_paths.append(target)
                    writer.write(
                        b'HTTP/1.1 101 Switching Protocols\r\n'
                        b'Upgrade: websocket\r\n'
                        b'Connection: Upgrade\r\n'
                        b'Sec-WebSocket-Accept: fake-accept\r\n'
                        b'Set-Cookie: evil=1\r\n\r\n'
                    )
                    await writer.drain()
                    while True:
                        chunk = await reader.read(1024)
                        if not chunk:
                            break
                        writer.write(b'echo:' + chunk)
                        await writer.drain()
                    return
                if target.startswith('/redir'):
                    writer.write(
                        b'HTTP/1.1 302 Found\r\n'
                        b'Location: /vnc.html?autoconnect=1\r\n'
                        b'Connection: close\r\nContent-Length: 0\r\n\r\n'
                    )
                else:
                    body = f'upstream:{method}:{target}'.encode('utf-8')
                    writer.write(
                        b'HTTP/1.1 200 OK\r\n'
                        b'Content-Type: text/html\r\n'
                        b'X-Frame-Options: DENY\r\n'
                        b'Set-Cookie: upstream_leak=1\r\n'
                        + f'Content-Length: {len(body)}\r\nConnection: close\r\n\r\n'.encode('ascii')
                        + body
                    )
                await writer.drain()
            except Exception:
                pass
            finally:
                writer.close()

        self.upstream_srv = await asyncio.start_server(handle_upstream, '127.0.0.1', 0)
        self.up_port = self.upstream_srv.sockets[0].getsockname()[1]

        self.now = 1_700_000_000.0
        self.supabase = FakeSupabase()
        cfg = remote.load_config({
            'REMOTE_ORIGIN': 'http://remote.test',
            'SUPABASE_URL': 'https://sb.example.test',
            'SUPABASE_PUBLISHABLE_KEY': 'pub-key',
            'REMOTE_MACHINES': json.dumps([{
                'id': 'aside-windows',
                'name': 'Aside Windows VM',
                'description': 'Windows 11 KVM VM',
                'target': f'http://127.0.0.1:{self.up_port}',
                'allowed_emails': [OWNER_EMAIL],
                'allowed_user_ids': [OWNER_UID],
            }]),
            'SESSION_RECHECK_SECONDS': '0.1',
        })
        self.gateway = remote.RemoteGateway(cfg, supabase=self.supabase, clock=lambda: self.now)
        self.gw_srv = await asyncio.start_server(self.gateway.handle_connection, '127.0.0.1', 0)
        self.gw_port = self.gw_srv.sockets[0].getsockname()[1]

    async def asyncTearDown(self) -> None:
        self.gw_srv.close()
        await self.gw_srv.wait_closed()
        self.upstream_srv.close()
        await self.upstream_srv.wait_closed()

    async def sign_in(self, user: tuple[str, str], next_path: str = '/') -> dict[str, str]:
        self.supabase.next_user = user
        body = url.urlencode({'next': next_path}).encode('ascii') if next_path != '/' else b''
        status, headers, _ = await raw_request(
            '127.0.0.1',
            self.gw_port,
            'POST',
            '/login',
            {
                'Origin': 'http://remote.test',
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body,
        )
        self.assertEqual(status, 303)
        jar = extract_cookies(headers)
        self.assertIn('cc-remote-flow', jar)
        status, headers, _ = await raw_request(
            '127.0.0.1',
            self.gw_port,
            'GET',
            '/callback?code=good-code',
            {'Cookie': cookie_header(jar)},
        )
        self.assertEqual(status, 303)
        self.assertEqual(headers['location'][0], next_path)
        session_jar = extract_cookies(headers)
        self.assertIn('cc-remote-session', session_jar)
        return session_jar

    async def test_healthz_and_unauthenticated_guards(self) -> None:
        status, _, body = await raw_request('127.0.0.1', self.gw_port, 'GET', '/healthz', {'Host': '127.0.0.1'})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {'ok': True})

        status, _, _ = await raw_request('127.0.0.1', self.gw_port, 'GET', '/console/aside-windows/')
        self.assertEqual(status, 401)

        status, _, _ = await raw_request(
            '127.0.0.1',
            self.gw_port,
            'POST',
            '/login',
            {'Origin': 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded'},
        )
        self.assertEqual(status, 403)

    async def test_pkce_flow_cannot_be_replayed(self) -> None:
        status, headers, _ = await raw_request(
            '127.0.0.1',
            self.gw_port,
            'POST',
            '/login',
            {'Origin': 'http://remote.test', 'Content-Type': 'application/x-www-form-urlencoded'},
        )
        self.assertEqual(status, 303)
        jar = extract_cookies(headers)
        s1, _, _ = await raw_request('127.0.0.1', self.gw_port, 'GET', '/callback?code=good-code', {'Cookie': cookie_header(jar)})
        self.assertEqual(s1, 303)
        s2, _, _ = await raw_request('127.0.0.1', self.gw_port, 'GET', '/callback?code=good-code', {'Cookie': cookie_header(jar)})
        self.assertEqual(s2, 403)

    async def test_unauthorized_user_cannot_see_or_access_machine(self) -> None:
        jar = await self.sign_in((OTHER_UID, OTHER_EMAIL))
        status, _, body = await raw_request('127.0.0.1', self.gw_port, 'GET', '/', {'Cookie': cookie_header(jar)})
        self.assertEqual(status, 200)
        self.assertIn(b'No machines assigned', body)
        self.assertNotIn(b'Aside Windows VM', body)

        for path in ('/m/aside-windows', '/console/aside-windows/', '/console/aside-windows/websockify'):
            s, _, _ = await raw_request('127.0.0.1', self.gw_port, 'GET', path, {'Cookie': cookie_header(jar)})
            self.assertEqual(s, 403, path)

    async def test_owner_dashboard_console_and_http_proxy(self) -> None:
        jar = await self.sign_in((OWNER_UID, OWNER_EMAIL), next_path='/m/aside-windows')
        status, _, body = await raw_request('127.0.0.1', self.gw_port, 'GET', '/', {'Cookie': cookie_header(jar)})
        self.assertEqual(status, 200)
        self.assertIn(b'Aside Windows VM', body)
        self.assertIn(b'Online', body)

        status, hdrs, body = await raw_request('127.0.0.1', self.gw_port, 'GET', '/m/aside-windows', {'Cookie': cookie_header(jar)})
        self.assertEqual(status, 200)
        self.assertIn(b'/console/aside-windows/?autoconnect=true&amp;resize=scale', body)
        jar.update(extract_cookies(hdrs))

        status, hdrs, body = await raw_request(
            '127.0.0.1',
            self.gw_port,
            'GET',
            '/console/aside-windows/app/ui.js?v=1',
            {'Cookie': cookie_header(jar), 'Authorization': 'Bearer secret'},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body, b'upstream:GET:/app/ui.js?v=1')
        self.assertNotIn('cookie', self.seen_upstream_headers[-1])
        self.assertNotIn('authorization', self.seen_upstream_headers[-1])
        self.assertNotIn('x-frame-options', hdrs)
        self.assertNotIn('set-cookie', hdrs)
        self.assertEqual(hdrs['content-security-policy'][0], "frame-ancestors 'self'")

        status, hdrs, _ = await raw_request(
            '127.0.0.1',
            self.gw_port,
            'GET',
            '/console/aside-windows/redir',
            {'Cookie': cookie_header(jar)},
        )
        self.assertEqual(status, 302)
        self.assertEqual(hdrs['location'][0], '/console/aside-windows/vnc.html?autoconnect=1')

    async def test_websocket_proxy_origin_check_and_logout_revocation(self) -> None:
        jar = await self.sign_in((OWNER_UID, OWNER_EMAIL))
        status, _, _ = await raw_request(
            '127.0.0.1',
            self.gw_port,
            'GET',
            '/console/aside-windows/websockify',
            {
                'Cookie': cookie_header(jar),
                'Origin': 'https://evil.example',
                'Connection': 'Upgrade',
                'Upgrade': 'websocket',
                'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version': '13',
            },
        )
        self.assertEqual(status, 403)

        reader, writer = await asyncio.open_connection('127.0.0.1', self.gw_port)
        try:
            writer.write((
                'GET /console/aside-windows/websockify HTTP/1.1\r\n'
                'Host: remote.test\r\n'
                'Origin: http://remote.test\r\n'
                f'Cookie: {cookie_header(jar)}\r\n'
                'Connection: Upgrade\r\n'
                'Upgrade: websocket\r\n'
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
                'Sec-WebSocket-Version: 13\r\n\r\n'
            ).encode('latin1'))
            await writer.drain()
            raw_head = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 5)
            self.assertTrue(raw_head.startswith(b'HTTP/1.1 101 Switching Protocols'))
            self.assertNotIn(b'Set-Cookie', raw_head)
            self.assertEqual(self.seen_ws_paths[-1], '/websockify')

            writer.write(b'hello-vnc')
            await writer.drain()
            echoed = await asyncio.wait_for(reader.read(64), 5)
            self.assertEqual(echoed, b'echo:hello-vnc')

            # Logout immediately cancels active WebSocket tunnel.
            lo_status, _, _ = await raw_request(
                '127.0.0.1',
                self.gw_port,
                'POST',
                '/logout',
                {'Origin': 'http://remote.test', 'Cookie': cookie_header(jar)},
            )
            self.assertEqual(lo_status, 303)
            eof = await asyncio.wait_for(reader.read(64), 3)
            self.assertEqual(eof, b'')
        finally:
            writer.close()

    async def test_session_refresh_before_expiry(self) -> None:
        jar = await self.sign_in((OWNER_UID, OWNER_EMAIL))
        self.now += 3550
        status, _, body = await raw_request('127.0.0.1', self.gw_port, 'GET', '/', {'Cookie': cookie_header(jar)})
        self.assertEqual(status, 200)
        self.assertIn(b'Aside Windows VM', body)
        self.assertEqual(self.supabase.refresh_calls, 1)

    async def test_root_websockify_fallback_enforces_allowlist(self) -> None:
        other_jar = await self.sign_in((OTHER_UID, OTHER_EMAIL))
        other_jar['cc-remote-active'] = 'aside-windows'
        status, _, _ = await raw_request(
            '127.0.0.1',
            self.gw_port,
            'GET',
            '/websockify',
            {
                'Cookie': cookie_header(other_jar),
                'Origin': 'http://remote.test',
                'Connection': 'Upgrade',
                'Upgrade': 'websocket',
                'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version': '13',
            },
        )
        self.assertEqual(status, 403)

        owner_jar = await self.sign_in((OWNER_UID, OWNER_EMAIL))
        status, hdrs, _ = await raw_request(
            '127.0.0.1', self.gw_port, 'GET', '/m/aside-windows', {'Cookie': cookie_header(owner_jar)}
        )
        self.assertEqual(status, 200)
        owner_jar.update(extract_cookies(hdrs))
        reader, writer = await asyncio.open_connection('127.0.0.1', self.gw_port)
        try:
            writer.write((
                'GET /websockify HTTP/1.1\r\n'
                'Host: remote.test\r\n'
                'Origin: http://remote.test\r\n'
                f'Cookie: {cookie_header(owner_jar)}\r\n'
                'Connection: Upgrade\r\n'
                'Upgrade: websocket\r\n'
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
                'Sec-WebSocket-Version: 13\r\n\r\n'
            ).encode('latin1'))
            await writer.drain()
            raw_head = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 5)
            self.assertTrue(raw_head.startswith(b'HTTP/1.1 101 Switching Protocols'))
            self.assertEqual(self.seen_ws_paths[-1], '/websockify')
        finally:
            writer.close()


if __name__ == '__main__':
    unittest.main()
