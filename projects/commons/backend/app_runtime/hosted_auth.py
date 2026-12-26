"""PKCE browser sign-in and host-bound sessions. No tokens are persisted.

Supabase access tokens stay in bounded process memory; cookies/tickets contain
only random references. Restart signs browsers out. No refresh tokens are kept.
"""
import asyncio
import base64
import hashlib
import hmac
import json
import secrets
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import UUID

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from starlette.concurrency import run_in_threadpool

from .core import route_for_host

SESSION = '__Host-commons-session'
LOGIN = '__Host-commons-login'
EDGE_AUTH = 'x-commons-edge-auth'
EDGE_HOST = 'x-commons-edge-host'
CALLER = 'x-commons-apps-caller'
CALLER_REJECTED = 'Apps caller not recognized'
PRIVATE_HEADERS = {
    "Cache-Control": "private, no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "frame-ancestors 'self'",
}
BROWSER_HEADERS = {
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
}

TESTER_LOGIN_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Test Account Sign-In · Cozy Commons</title>
</head>
<body>
  <main>
    <h1>Signing in as test account</h1>
    <p id="status" role="status">Completing sign-in…</p>
  </main>
  <script src="/_commons/tester-login.js"></script>
</body>
</html>
"""

TESTER_LOGIN_JS = """(function () {
  var status = document.getElementById('status');
  function fail(message) {
    if (status) {
      status.setAttribute('role', 'alert');
      status.textContent = message;
    }
  }
  var params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  var code = params.get('code') || '';
  try {
    window.history.replaceState(null, '', window.location.pathname);
  } catch (e) {}
  if (!code) {
    fail('Missing sign-in code. Generate a fresh link from Cozy Commons Admin.');
    return;
  }
  fetch('/_commons/tester-login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: code }).toString()
  }).then(function (response) {
    if (response.ok) {
      window.location.replace('/');
      return;
    }
    return response.json().catch(function () { return {}; }).then(function (data) {
      fail(typeof data.detail === 'string' ? data.detail : 'This sign-in link has expired or was already used.');
    });
  }).catch(function () {
    fail('Could not reach Cozy Commons to finish sign-in. Try again.');
  });
})();
"""


class Budget:
    """Bound unauthenticated allocation and Auth API work on a small VPS."""
    def __init__(self, maximum):
        self.maximum = maximum
        self.lock = threading.Lock()
        self.window, self.count = 0, 0

    def take(self):
        with self.lock:
            window = int(time.monotonic() // 60)
            if window != self.window:
                self.window, self.count = window, 0
            if self.count >= self.maximum:
                raise HTTPException(429, 'Sign-in is busy; retry shortly', headers={'Retry-After': '60'})
            self.count += 1


class Ephemeral:
    def __init__(self):
        self.lock = threading.Lock()
        self.entries = {}

    def put(self, value, ttl):
        with self.lock:
            now = time.monotonic()
            self.entries = {k: v for k, v in self.entries.items() if v[0] > now}
            if len(self.entries) >= 4096:
                raise HTTPException(429, 'Too many sign-in sessions; retry later')
            key = secrets.token_urlsafe(32)
            self.entries[key] = (now + ttl, value)
            return key

    def delete_where(self, predicate):
        with self.lock:
            self.entries = {k: v for k, v in self.entries.items() if not predicate(v[1])}

    def get(self, key, consume=False):
        with self.lock:
            entry = self.entries.pop(key, None) if consume else self.entries.get(key)
            if entry and entry[0] > time.monotonic():
                return entry[1]
        return None


def cookie(response, name, value, ttl):
    response.set_cookie(name, value, max_age=ttl, secure=True, httponly=True, samesite='lax', path='/')
    return response


async def form_fields(request):
    if request.headers.get("content-type", "").split(";")[0] != "application/x-www-form-urlencoded":
        raise HTTPException(415, "Unsupported form")
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 160000:
            raise HTTPException(413, "Form exceeds size limit")
        raw.extend(chunk)
    try:
        values = parse_qs(raw.decode(), keep_blank_values=True, max_num_fields=12)
    except ValueError:
        raise HTTPException(422, "Invalid form") from None
    if any(len(value) != 1 for value in values.values()):
        raise HTTPException(422, "Invalid form")
    return {key: value[0] for key, value in values.items()}


class HostedAuth:
    def __init__(self, settings, store):
        self.settings, self.store = settings, store
        self.pending, self.sessions, self.tickets = Ephemeral(), Ephemeral(), Ephemeral()
        self.families = Ephemeral()
        self.login_budget, self.auth_budget = Budget(600), Budget(6000)
        self.tester_budget = Budget(120)
        # Each slot is a blocking Supabase call; stay well under the 40-thread pool.
        self.auth_slots = threading.BoundedSemaphore(16)
        self.tester_slots = threading.BoundedSemaphore(4)
        self.checks = {}

    def new_session(self, host, token, family=None):
        if family is None:
            family = self.families.put(True, 3600)
        if not self.families.get(family):
            raise HTTPException(401, 'Sign-in expired')
        return self.sessions.put({'host': host, 'token': token, 'family': family,
                                  'csrf': secrets.token_urlsafe(32)}, 3600)

    def user(self, token):
        if not token or len(token) > 16384:
            return None
        self.auth_budget.take()
        if not self.auth_slots.acquire(blocking=False):
            raise HTTPException(503, 'Sign-in is busy; retry shortly')
        try:
            with httpx.Client(timeout=10, follow_redirects=False) as client:
                result = client.get(self.settings.supabase_url + '/auth/v1/user', headers={
                    'apikey': self.settings.publishable_key, 'Authorization': 'Bearer ' + token})
            if result.status_code != 200:
                return None
            data = result.json()
            if data.get('is_anonymous') or data.get('role') != 'authenticated':
                return None
            user_id = str(UUID(data['id']))
            # Decode only AFTER Auth has validated this exact access token. No
            # unverified claim or user_metadata can establish identity/access.
            encoded = token.split('.')[1]
            claims = json.loads(base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)))
            if (claims.get('sub') != user_id or claims.get('iss') != self.settings.supabase_url + '/auth/v1'
                    or claims.get('aud') != 'authenticated' or claims.get('role') != 'authenticated'):
                return None
            client_id = claims.get('client_id')
            if client_id is not None and client_id != self.settings.mcp_client_id:
                return None
            return user_id
        except (httpx.HTTPError, ValueError, KeyError, TypeError, IndexError):
            return None
        finally:
            self.auth_slots.release()

    def is_admin(self, token, user_id):
        # Check Commons admin status on every privileged operation.
        # No service-role key or cached role/UUID allowlist enters the manager.
        self.auth_budget.take()
        if not self.auth_slots.acquire(blocking=False):
            raise HTTPException(503, 'Admin check is busy; retry shortly')
        try:
            with httpx.Client(timeout=10, follow_redirects=False) as client:
                result = client.get('https://api.' + self.settings.domain + '/admin/session',
                                    headers={'Authorization': 'Bearer ' + token})
            data = result.json() if result.status_code == 200 else None
            return isinstance(data, dict) and data.get('id') == user_id
        except (httpx.HTTPError, ValueError, TypeError):
            return False
        finally:
            self.auth_slots.release()

    def _accounts_request(self, token, endpoint, payload):
        unavailable = 'Commons accounts are temporarily unavailable'
        if not self.settings.caller_secret:
            raise HTTPException(503, unavailable)
        self.auth_budget.take()
        if not self.auth_slots.acquire(blocking=False):
            raise HTTPException(503, unavailable)
        try:
            with httpx.Client(timeout=10, follow_redirects=False) as client:
                result = client.post(
                    f'https://api.{self.settings.domain}/admin/internal/{endpoint}',
                    json=payload,
                    headers={'Authorization': 'Bearer ' + token, CALLER: self.settings.caller_secret},
                )
            if result.status_code in {403, 404}:
                raise HTTPException(result.status_code, 'Account lookup unavailable')
            result.raise_for_status()
            data = result.json()
            if isinstance(data, dict):
                return data
        except (httpx.HTTPError, ValueError):
            pass
        finally:
            self.auth_slots.release()
        raise HTTPException(503, unavailable)

    def member_profiles(self, token, user_ids, admin_only_user_ids=()):
        profiles = {}
        caller_is_admin = False
        confirmed = set(user_ids)
        ids = sorted(confirmed) + sorted(set(admin_only_user_ids) - confirmed)
        try:
            for start in range(0, len(ids), 200):
                batch_ids = ids[start:start + 200]
                payload = {'user_ids': [uid for uid in batch_ids if uid in confirmed],
                           'admin_only_user_ids': [uid for uid in batch_ids if uid not in confirmed]}
                result = self._accounts_request(token, 'app-profiles', payload)
                batch = result.get('profiles')
                if not isinstance(batch, dict):
                    raise ValueError('Invalid profiles')
                is_admin = result.get('caller_is_admin') is True
                caller_is_admin = is_admin if start == 0 else caller_is_admin and is_admin
                profiles.update({uid: profile for uid, profile in batch.items() if isinstance(profile, dict)})
        except (HTTPException, ValueError):
            return {'caller_is_admin': False, 'profiles': {}}
        if not caller_is_admin:
            public_profiles = {}
            for uid, profile in profiles.items():
                if uid in confirmed and set(profile) == {'display_name'}:
                    name = profile['display_name']
                    safe_name = name.strip() if isinstance(name, str) and '@' not in name else ''
                    public_profiles[uid] = {'display_name': safe_name or None}
            profiles = public_profiles
        return {'caller_is_admin': caller_is_admin, 'profiles': profiles}

    def resolve_member_email(self, token, email):
        result = self._accounts_request(token, 'app-resolve-member', {'email': email})
        try:
            return str(UUID(result['user_id']))
        except (KeyError, ValueError, TypeError, AttributeError):
            raise HTTPException(503, 'Commons accounts are temporarily unavailable') from None

    def redeem_tester_code(self, host, code, client_ip=None):
        unavailable = 'Test sign-in is temporarily unavailable'
        api_base = (self.settings.api_url or f'https://api.{self.settings.domain}').rstrip('/')
        if not self.settings.caller_secret:
            raise HTTPException(503, unavailable)
        self.tester_budget.take()
        if not self.tester_slots.acquire(blocking=False):
            raise HTTPException(503, 'Test sign-in is busy; retry shortly')
        body = {'code': code, 'target_host': host}
        if isinstance(client_ip, str) and client_ip.strip() and len(client_ip.strip()) <= 64 and client_ip.isascii():
            body['client_ip'] = client_ip.strip()
        try:
            with httpx.Client(timeout=10, follow_redirects=False) as client:
                result = client.post(
                    f'{api_base}/admin/internal/tester-redeem',
                    json=body,
                    headers={CALLER: self.settings.caller_secret},
                )
        except httpx.HTTPError:
            raise HTTPException(503, unavailable) from None
        finally:
            self.tester_slots.release()
        if result.status_code in {400, 401, 403, 404}:
            raise HTTPException(401, 'This sign-in link has expired or was already used.')
        if result.status_code == 429:
            raise HTTPException(429, 'Sign-in is busy; retry shortly')
        if result.status_code != 200:
            raise HTTPException(503, unavailable)
        try:
            data = result.json()
            access_token = data['access_token']
            expected_user = str(UUID(data['user_id']))
        except (ValueError, KeyError, TypeError):
            raise HTTPException(503, unavailable) from None
        verified = self.user(access_token)
        if not verified or verified != expected_user:
            raise HTTPException(401, 'Test sign-in could not be verified.')
        return access_token

    def require_edge(self, request):
        secret = self.settings.edge_auth_secret
        if not secret:
            raise HTTPException(404, 'Not found')
        supplied = request.headers.getlist(EDGE_AUTH)
        if len(supplied) != 1 or not hmac.compare_digest(supplied[0].encode(), secret.encode()):
            raise HTTPException(403, 'Edge caller not recognized')

    def host(self, request):
        host = request.headers.get('host', '')
        edge_hosts = request.headers.getlist(EDGE_HOST)
        if edge_hosts:
            self.require_edge(request)
            if (host != self.settings.portal or not request.scope['path'].startswith('/_commons/')
                    or len(edge_hosts) != 1 or edge_hosts[0] == self.settings.portal):
                raise HTTPException(400, 'Invalid edge host')
            host = edge_hosts[0]
        if host == self.settings.portal:
            return host
        if route_for_host(self.store, host, self.settings):
            return host
        raise HTTPException(400, 'Unknown app host')

    def app_of(self, url):
        """The app whose host serves url, or None for any other origin."""
        try:
            parsed = urlsplit(url)
            if parsed.port not in {None, 443} or parsed.username or parsed.password:
                return None
            host = parsed.hostname or ''
        except ValueError:
            return None
        suffix = '.' + self.settings.domain
        label = host[:-len(suffix)] if host.endswith(suffix) else ''
        if parsed.scheme != 'https' or not label or '.' in label:
            return None
        return label.split('--')[0]

    def same_app(self, request, app):
        """Refuse requests another app's page started with this app's cookie.

        Sibling app hosts are one site, so SameSite=Lax still attaches a member's
        session to fetches, WebSockets, subresources and frames they trigger.
        Top-level navigations stay allowed: the other page cannot read them.
        """
        origin = request.headers.get('origin')
        if origin is not None:
            return self.app_of(origin) == app
        site = request.headers.get('sec-fetch-site')
        if site in {'same-origin', 'none'}:
            return True
        framed = request.headers.get('sec-fetch-dest') in {'iframe', 'frame', 'embed', 'object'}
        if (site is not None and request.headers.get('sec-fetch-mode') == 'navigate' and not framed
                and request.scope.get('method') in {'GET', 'HEAD'} and not request.headers.get('upgrade')):
            return True
        # Cross-origin subresources and frames, or a browser without Fetch
        # Metadata: only a referring page on this app can vouch for them.
        referer = request.headers.get('referer')
        if referer is not None:
            return self.app_of(referer) == app
        # Read-only navigation must work without browser metadata. Edge
        # response isolation blocks sibling apps from reading these responses.
        # Never extend this fallback to mutations or WebSocket handshakes.
        method = request.scope.get('method')
        upgrade = request.scope['type'] == 'websocket' or request.headers.get('upgrade')
        return site is None and method in {'GET', 'HEAD'} and not upgrade

    def session(self, request):
        host = self.host(request)
        entry = self.sessions.get(request.cookies.get(SESSION, ''))
        return entry if entry and entry['host'] == host and self.families.get(entry['family']) else None

    def identify(self, request):
        headers = request.headers.getlist('authorization')
        if len(headers) != 1 or not headers[0].startswith('Bearer '):
            return None
        callers = request.headers.getlist(CALLER)
        secret = self.settings.caller_secret
        if not secret or len(callers) != 1 or not secrets.compare_digest(callers[0].encode(), secret.encode()):
            raise HTTPException(401, CALLER_REJECTED)
        return self.user(headers[0][7:])

    def browser_user(self, request, session):
        who = self.user(session['token']) if session else None
        return who if who and self.session(request) is session else None

    async def shared_browser_user(self, request, session):
        """browser_user, with one live check for requests that arrive together.

        A page load sends dozens at once. The answer is dropped as soon as the
        check finishes, so a revoked sign-in is refused on the next request.
        """
        if not session:
            return None
        token = session['token']

        def finished(check):
            self.checks.pop(token, None)
            if not check.cancelled():
                check.exception()

        check = self.checks.get(token)
        if check is None:
            check = self.checks[token] = asyncio.ensure_future(run_in_threadpool(self.user, token))
            check.add_done_callback(finished)
        who = await asyncio.shield(check)
        return who if who and self.session(request) is session else None

    async def portal_form(self, request):
        if request.headers.getlist('origin') != [self.settings.url(self.settings.portal)]:
            raise HTTPException(403, 'Origin denied')
        session = self.session(request)
        if not session or session['host'] != self.settings.portal:
            raise HTTPException(401, 'Sign in to Cozy Commons Apps')
        fields = await form_fields(request)
        if not secrets.compare_digest(fields.get('csrf', '').encode(), session['csrf'].encode()):
            raise HTTPException(403, 'Invalid form token')
        who = await run_in_threadpool(self.browser_user, request, session)
        if not who:
            raise HTTPException(401, 'Sign in to Cozy Commons Apps')
        return who, fields

    def install(self, app):
        @app.get('/_commons/login')
        def login(request: Request, app_state: str | None = None):
            self.login_budget.take()
            host = self.host(request)
            if host != self.settings.portal:
                state = self.pending.put({'host': host}, 300)
                url = self.settings.url(self.settings.portal) + '/_commons/authorize?' + urlencode({'target': host, 'state': state})
                return cookie(RedirectResponse(url, headers=BROWSER_HEADERS), LOGIN, state, 300)
            if app_state is not None:
                if len(app_state) > 128:
                    raise HTTPException(400, 'Sign-in expired; reopen the app')
                continuation = self.pending.get(app_state)
                if not continuation or not continuation.get('host'):
                    raise HTTPException(400, 'Sign-in expired; reopen the app')
            verifier = secrets.token_urlsafe(48)
            state = self.pending.put({'verifier': verifier, 'app_state': app_state}, 300)
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
            url = self.settings.supabase_url + '/auth/v1/authorize?' + urlencode({
                'provider': 'google', 'redirect_to': self.settings.url(host) + '/_commons/callback',
                'code_challenge': challenge, 'code_challenge_method': 's256'})
            return cookie(RedirectResponse(url, headers=BROWSER_HEADERS), LOGIN, state, 300)

        @app.get('/_commons/callback')
        def callback(request: Request, code: str = ''):
            if self.host(request) != self.settings.portal or not code or len(code) > 4096:
                raise HTTPException(400, 'Invalid sign-in callback')
            pending = self.pending.get(request.cookies.get(LOGIN, ''), consume=True)
            if not pending or 'verifier' not in pending:
                raise HTTPException(400, 'Sign-in expired; start again')
            try:
                with httpx.Client(timeout=10, follow_redirects=False) as client:
                    result = client.post(self.settings.supabase_url + '/auth/v1/token?grant_type=pkce',
                        headers={'apikey': self.settings.publishable_key},
                        json={'auth_code': code, 'code_verifier': pending['verifier']})
                result.raise_for_status()
                token = result.json()['access_token']
                if not self.user(token):
                    raise ValueError('Invalid user')
            except (httpx.HTTPError, ValueError, KeyError, TypeError):
                raise HTTPException(401, 'Sign-in failed; start again') from None
            session = self.new_session(self.settings.portal, token)
            destination = '/'
            app_state = pending.get('app_state')
            continuation = self.pending.get(app_state) if isinstance(app_state, str) else None
            if continuation and continuation.get('host'):
                destination = '/_commons/authorize?' + urlencode({
                    'target': continuation['host'], 'state': app_state,
                })
            response = cookie(RedirectResponse(destination, status_code=303, headers=BROWSER_HEADERS), SESSION, session, 3600)
            response.delete_cookie(LOGIN, path='/', secure=True, httponly=True, samesite='lax')
            return response

        @app.get('/_commons/authorize')
        def authorize(request: Request, target: str, state: str):
            if self.host(request) != self.settings.portal:
                raise HTTPException(400, 'Use the Apps sign-in page')
            pending = self.pending.get(state)
            if not pending or pending.get('host') != target:
                raise HTTPException(400, 'Sign-in expired; reopen the app')
            session = self.session(request)
            if not session or not self.user(session['token']):
                return RedirectResponse('/_commons/login?' + urlencode({'app_state': state}), headers=BROWSER_HEADERS)
            ticket = self.tickets.put({'host': target, 'state': state, 'token': session['token'], 'family': session['family']}, 60)
            return RedirectResponse(self.settings.url(target) + '/_commons/complete?' + urlencode({'code': ticket}), status_code=303, headers=BROWSER_HEADERS)

        @app.get('/_commons/complete')
        def complete(request: Request, code: str = ''):
            host = self.host(request)
            if not code or len(code) > 128:
                raise HTTPException(400, 'Invalid sign-in callback')
            entry = self.tickets.get(code, consume=True)
            state = request.cookies.get(LOGIN, '')
            if not entry or entry['host'] != host or not secrets.compare_digest(entry['state'], state):
                raise HTTPException(401, 'Sign-in expired; reopen the app')
            if not self.pending.get(state, consume=True):
                raise HTTPException(401, 'Sign-in expired; reopen the app')
            key = self.new_session(host, entry['token'], entry['family'])
            response = cookie(RedirectResponse('/', status_code=303, headers=BROWSER_HEADERS), SESSION, key, 3600)
            response.delete_cookie(LOGIN, path='/', secure=True, httponly=True, samesite='lax')
            return response

        @app.get('/_commons/tester-login')
        def tester_login_page(request: Request):
            host = self.host(request)
            if host == self.settings.portal:
                raise HTTPException(400, 'Use an app host')
            return HTMLResponse(TESTER_LOGIN_HTML, headers=BROWSER_HEADERS)

        @app.get('/_commons/tester-login.js')
        def tester_login_script(request: Request):
            host = self.host(request)
            if host == self.settings.portal:
                raise HTTPException(400, 'Use an app host')
            return Response(content=TESTER_LOGIN_JS, media_type='application/javascript', headers=BROWSER_HEADERS)

        @app.post('/_commons/tester-login')
        async def tester_login_complete(request: Request):
            host = self.host(request)
            if host == self.settings.portal:
                raise HTTPException(400, 'Use an app host')
            if request.headers.getlist('origin') != [self.settings.url(host)]:
                raise HTTPException(403, 'Origin denied')
            fields = await form_fields(request)
            code = fields.get('code', '')
            if not (16 <= len(code) <= 128) or not code.isascii():
                raise HTTPException(401, 'This sign-in link has expired or was already used.')
            client_ip = (request.headers.get('cf-connecting-ip') or '').strip() or (
                request.client.host if request.client and request.client.host else None
            )
            token = await run_in_threadpool(self.redeem_tester_code, host, code, client_ip)
            key = self.new_session(host, token)
            response = cookie(JSONResponse({'ok': True, 'redirect': '/'}, headers=BROWSER_HEADERS), SESSION, key, 3600)
            response.delete_cookie(LOGIN, path='/', secure=True, httponly=True, samesite='lax')
            return response

        @app.post('/_commons/logout')
        async def logout(request: Request):
            host = self.host(request)
            if request.headers.getlist('origin') != [self.settings.url(host)]:
                raise HTTPException(403, 'Origin denied')
            key = request.cookies.get(SESSION, '')
            session = self.session(request)
            if session and host == self.settings.portal:
                fields = await form_fields(request)
                if not secrets.compare_digest(fields.get("csrf", "").encode(), session["csrf"].encode()):
                    raise HTTPException(403, "Invalid form token")
            if session:
                self.sessions.get(key, consume=True)
            if session and host == self.settings.portal:
                family = session['family']
                # Live family checks also reject a ticket/session issued by an
                # in-flight request after this deletion. Snapshot deletion alone
                # would race a slow upstream user verification.
                self.families.get(family, consume=True)
                self.sessions.delete_where(lambda entry: entry.get('family') == family)
                self.tickets.delete_where(lambda entry: entry.get('family') == family)
            if host == self.settings.portal and request.query_params.get("return_to_portal") == "1":
                response = RedirectResponse("/", status_code=303, headers=BROWSER_HEADERS)
            else:
                response = Response(status_code=204, headers=BROWSER_HEADERS)
            response.delete_cookie(SESSION, path='/', secure=True, httponly=True, samesite='lax')
            return response
