"""PKCE browser sign-in and host-bound sessions.

Cookies and tickets contain only random references. Supabase tokens stay sealed in
`sessions.py`, survive a restart and are renewed before they expire. Every request still
asks Supabase Auth, so a revoked sign-in stops at once. A sign-in is refused only when
Supabase refuses it. When Supabase cannot answer, the request gets a 503.

With a portal OAuth client configured, the portal asks cozycommons.dev who is signed in
through Supabase's OAuth server. Without one it starts its own Google sign-in.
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
from .sessions import LONGEST_S

SESSION = '__Host-commons-session'
LOGIN = '__Host-commons-login'
EDGE_AUTH = 'x-commons-edge-auth'
EDGE_HOST = 'x-commons-edge-host'
CALLER = 'x-commons-apps-caller'
CALLER_REJECTED = 'Apps caller not recognized'
AUTH_UNAVAILABLE = 'Sign-in could not be checked; retry shortly'
# The edge waits 8 seconds. Answer first, so it hears the reason instead of giving up.
ANSWER_S = 5
UPSTREAM_TIMEOUT = httpx.Timeout(4, connect=2)
RENEW_EARLY_S = 300
# Where a native client's sign-in sheet returns, by app and client name. Nothing in a request can add to it.
NATIVE_CALLBACKS = {('sprout', 'ios'): 'sprout-signin://complete'}
# Shared native shell callbacks allowed on any registered app host (never the portal).
SHELL_NATIVE_CALLBACKS = {'cozy-ios': 'cozycommons-signin://complete'}
REFUSED = {400, 401, 403, 404}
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


async def answer_within(seconds, work, *args):
    """Run blocking work, and stop waiting for it in time to answer the edge."""
    running = asyncio.ensure_future(run_in_threadpool(work, *args))
    running.add_done_callback(lambda done: done.cancelled() or done.exception())
    try:
        return await asyncio.wait_for(asyncio.shield(running), seconds)
    except TimeoutError:
        raise HTTPException(503, 'Commons took too long to answer; retry shortly') from None


def signed_in_tokens(data):
    """The parts of a Supabase token answer that a sign-in keeps."""
    if not isinstance(data, dict):
        raise ValueError('Invalid sign-in answer')
    token, refresh_token, expires_in = data.get('access_token'), data.get('refresh_token'), data.get('expires_in', 3600)
    if (not isinstance(token, str) or not token or refresh_token == '' or not isinstance(refresh_token, str | None)
            or type(expires_in) is not int or expires_in <= 0):
        raise ValueError('Invalid sign-in answer')
    return {'token': token, 'refresh_token': refresh_token, 'expires_in': expires_in}


def token_claims(token):
    """What a token says. Nothing here is verified, so ask Supabase about the token first."""
    try:
        encoded = token.split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)))
    except IndexError:
        raise ValueError('Invalid token') from None
    if not isinstance(claims, dict):
        raise ValueError('Invalid token')
    return claims


def renewed_tokens(data, held, *, oauth=False):
    """A complete renewal for the same user. Anything less must not replace tokens that still work.

    Supabase's OAuth server names the user only in the token, and may keep the refresh token.
    """
    renewal = signed_in_tokens(data)
    user = data.get('user')
    if oauth:
        user = {'id': token_claims(renewal['token']).get('sub')}
        if 'refresh_token' not in data:
            renewal['refresh_token'] = held['refresh_token']
    owner = token_claims(held['token']).get('sub')
    if ('expires_in' not in data or not renewal['refresh_token'] or not owner or not isinstance(user, dict) or user.get('id') != owner
            or token_claims(renewal['token']).get('sub') != owner):
        raise ValueError('Incomplete renewal')
    return renewal


class VerifiedUser(str):
    """A user ID that Supabase Auth just confirmed."""
    test_account = False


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
    def __init__(self, settings, store, sessions):
        self.settings, self.store, self.sessions = settings, store, sessions
        self.pending, self.tickets = Ephemeral(), Ephemeral()
        self.login_budget, self.auth_budget = Budget(600), Budget(6000)
        self.tester_budget = Budget(120)
        # Each slot is a blocking Supabase call; stay well under the 40-thread pool.
        self.auth_slots = threading.BoundedSemaphore(16)
        self.tester_slots = threading.BoundedSemaphore(4)
        self.checks = {}
        self.oauth_clients = {settings.mcp_client_id, settings.portal_client_id} - {''}
        # A refresh token works once, so one sign-in is never renewed twice at the same time.
        self.renewals = [threading.Lock() for _ in range(16)]

    def new_session(self, host, token, family=None, *, refresh_token=None, expires_in=3600):
        key = (self.sessions.join(host, family) if family
               else self.sessions.open(host, token, refresh_token, expires_in))
        if not key:
            raise HTTPException(401, 'Sign-in expired')
        return key

    def session_cookie(self, response, key):
        session = self.sessions.get(key)
        if not session:
            raise HTTPException(401, 'Sign-in expired')
        # The manager ends an idle sign-in sooner. The cookie only has to last as long as it could.
        ends = session['started_at'] + LONGEST_S if session['refresh_token'] else session['expires_at']
        return cookie(response, SESSION, key, max(1, int(ends - time.time())))

    def ask_auth(self, method, path, **request):
        """One bounded call to Supabase Auth. Raises 503 when it gave no usable answer."""
        self.auth_budget.take()
        if not self.auth_slots.acquire(blocking=False):
            raise HTTPException(503, 'Sign-in is busy; retry shortly')
        try:
            with httpx.Client(timeout=UPSTREAM_TIMEOUT, follow_redirects=False) as client:
                result = getattr(client, method)(self.settings.supabase_url + path, **request)
            return result.status_code, result.json() if result.status_code == 200 else None
        except (httpx.HTTPError, ValueError):
            raise HTTPException(503, AUTH_UNAVAILABLE) from None
        finally:
            self.auth_slots.release()

    def ask_oauth(self, **form):
        """Supabase's OAuth token endpoint. The portal is a public client, so it sends no secret."""
        return self.ask_auth('post', '/auth/v1/oauth/token',
                             headers={'apikey': self.settings.publishable_key}, data=form)

    def renewed_token(self, session):
        """The sign-in's access token, renewed when it is about to expire. None when it has ended."""
        def fresh(tokens):
            return not tokens['refresh_token'] or tokens['token_expires_at'] - time.time() > RENEW_EARLY_S

        if fresh(session):
            return session['token']
        family = session['family']
        lock = self.renewals[hash(family) % len(self.renewals)]
        if not lock.acquire(timeout=ANSWER_S):
            raise HTTPException(503, AUTH_UNAVAILABLE)
        try:
            held = self.sessions.tokens(family)
            if not held or fresh(held):
                return held and held['token']
            try:
                # The token says which kind of sign-in it is, so Google sign-ins outlive turning the setting on.
                client_id = token_claims(held['token']).get('client_id')
                if client_id:
                    status, data = self.ask_oauth(grant_type='refresh_token', client_id=client_id,
                                                  refresh_token=held['refresh_token'])
                else:
                    status, data = self.ask_auth('post', '/auth/v1/token?grant_type=refresh_token',
                                                 headers={'apikey': self.settings.publishable_key},
                                                 json={'refresh_token': held['refresh_token']})
                # A 401 here refuses the manager's own API key, which says nothing about the learner.
                if status in {400, 403}:
                    self.sessions.close_family(family)
                    return None
                if status != 200:
                    raise HTTPException(503, AUTH_UNAVAILABLE)
                renewal = renewed_tokens(data, held, oauth=bool(client_id))
            except (HTTPException, ValueError):
                if held['token_expires_at'] > time.time():
                    return held['token']
                raise HTTPException(503, AUTH_UNAVAILABLE) from None
            return renewal['token'] if self.sessions.renew(family, **renewal) else None
        finally:
            lock.release()

    def check(self, session):
        """Who the sign-in belongs to right now, and the token to use for them."""
        token = self.renewed_token(session)
        who = self.user(token) if token else None
        if who:
            self.sessions.slide(session)
        return who, token

    def user(self, token):
        """The confirmed user, None when Supabase refused the token, or a 503 when it could not say."""
        if not token or len(token) > 16384:
            return None
        status, data = self.ask_auth('get', '/auth/v1/user', headers={
            'apikey': self.settings.publishable_key, 'Authorization': 'Bearer ' + token})
        if status in REFUSED:
            return None
        if status != 200:
            raise HTTPException(503, AUTH_UNAVAILABLE)
        try:
            user_id, role, metadata = str(UUID(data['id'])), data['role'], data.get('app_metadata') or {}
            # Decode only AFTER Auth has validated this exact access token. No
            # unverified claim or user_metadata can establish identity/access.
            claims = token_claims(token)
            if (not isinstance(role, str) or not isinstance(metadata, dict) or claims.get('sub') != user_id
                    or not isinstance(data.get('is_anonymous', False), bool)):
                raise ValueError('Invalid user answer')
        except (ValueError, KeyError, TypeError, AttributeError):
            # Supabase accepted the token, but the answer names no usable user. That is not a refusal.
            raise HTTPException(503, AUTH_UNAVAILABLE) from None
        client_id = claims.get('client_id')
        if (data.get('is_anonymous') or role != 'authenticated'
                or claims.get('iss') != self.settings.supabase_url + '/auth/v1'
                or claims.get('aud') != 'authenticated' or claims.get('role') != 'authenticated'
                or (client_id is not None and client_id not in self.oauth_clients)):
            return None
        who = VerifiedUser(user_id)
        who.test_account = metadata.get('commons_test_account') is True
        return who

    def callback_url(self):
        return self.settings.url(self.settings.portal) + '/_commons/callback'

    def exchange_code(self, code, verifier, client_id=None):
        """Tokens for a finished sign-in. A 401 only when Supabase refused the code or its user."""
        if client_id:
            status, data = self.ask_oauth(grant_type='authorization_code', client_id=client_id, code=code,
                                          code_verifier=verifier, redirect_uri=self.callback_url())
        else:
            status, data = self.ask_auth('post', '/auth/v1/token?grant_type=pkce',
                                         headers={'apikey': self.settings.publishable_key},
                                         json={'auth_code': code, 'code_verifier': verifier})
        if status in {400, 403, 404}:
            raise HTTPException(401, 'Sign-in failed; start again')
        try:
            if status != 200:
                raise ValueError('No answer')
            tokens = signed_in_tokens(data)
        except ValueError:
            raise HTTPException(503, 'Sign-in could not be finished; start again') from None
        who = self.user(tokens['token'])
        # The consent page refuses test accounts too, but an agent could approve without that page.
        if not who or (client_id and who.test_account):
            raise HTTPException(401, 'Sign-in failed; start again')
        return tokens

    def is_admin(self, token, user_id):
        # Check Commons admin status on every privileged operation.
        # No service-role key or cached role/UUID allowlist enters the manager.
        self.auth_budget.take()
        if not self.auth_slots.acquire(blocking=False):
            raise HTTPException(503, 'Admin check is busy; retry shortly')
        try:
            with httpx.Client(timeout=UPSTREAM_TIMEOUT, follow_redirects=False) as client:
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
            with httpx.Client(timeout=UPSTREAM_TIMEOUT, follow_redirects=False) as client:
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
            with httpx.Client(timeout=UPSTREAM_TIMEOUT, follow_redirects=False) as client:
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

    def native_client(self, request, host):
        """The native client a sign-in was started for, or None for a browser. Anything unlisted is refused."""
        named = request.query_params.getlist('client')
        if not named:
            return None
        if len(named) != 1 or host == self.settings.portal:
            raise HTTPException(400, 'Unknown sign-in client')
        client = named[0]
        app_name = host.removesuffix('.' + self.settings.domain)
        if (app_name, client) not in NATIVE_CALLBACKS and client not in SHELL_NATIVE_CALLBACKS:
            raise HTTPException(400, 'Unknown sign-in client')
        return client

    def native_callback(self, host, client):
        app_name = host.removesuffix('.' + self.settings.domain)
        return NATIVE_CALLBACKS.get((app_name, client)) or SHELL_NATIVE_CALLBACKS[client]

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
        return entry if entry and entry['host'] == host else None

    def identify(self, request):
        headers = request.headers.getlist('authorization')
        if len(headers) != 1 or not headers[0].startswith('Bearer '):
            return None
        callers = request.headers.getlist(CALLER)
        secret = self.settings.caller_secret
        if not secret or len(callers) != 1 or not secrets.compare_digest(callers[0].encode(), secret.encode()):
            raise HTTPException(401, CALLER_REJECTED)
        return self.user(headers[0][7:])

    def confirmed(self, request, session, who, token):
        current = self.session(request)
        if not who or not current or current['id'] != session['id']:
            return None
        session['token'] = token
        return who

    def browser_user(self, request, session):
        return self.confirmed(request, session, *self.check(session)) if session else None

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
            check = self.checks[token] = asyncio.ensure_future(run_in_threadpool(self.check, session))
            check.add_done_callback(finished)
        try:
            who, token = await asyncio.wait_for(asyncio.shield(check), ANSWER_S)
        except TimeoutError:
            raise HTTPException(503, AUTH_UNAVAILABLE) from None
        return self.confirmed(request, session, who, token)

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
            client = self.native_client(request, host)
            if host != self.settings.portal:
                # The state decides where the ticket goes. `client` in the address only tells the app it was understood.
                state = self.pending.put({'host': host, 'client': client}, 300)
                url = self.settings.url(self.settings.portal) + '/_commons/authorize?' + urlencode({
                    'target': host, 'state': state, **({'client': client} if client else {})})
                return cookie(RedirectResponse(url, headers=BROWSER_HEADERS), LOGIN, state, 300)
            if app_state is not None:
                if len(app_state) > 128:
                    raise HTTPException(400, 'Sign-in expired; reopen the app')
                continuation = self.pending.get(app_state)
                if not continuation or not continuation.get('host'):
                    raise HTTPException(400, 'Sign-in expired; reopen the app')
            verifier = secrets.token_urlsafe(48)
            client_id = self.settings.portal_client_id
            state = self.pending.put({'verifier': verifier, 'app_state': app_state, 'client_id': client_id}, 300)
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
            if client_id:
                url = self.settings.supabase_url + '/auth/v1/oauth/authorize?' + urlencode({
                    'response_type': 'code', 'client_id': client_id, 'redirect_uri': self.callback_url(),
                    'scope': 'email', 'code_challenge': challenge, 'code_challenge_method': 'S256'})
            else:
                url = self.settings.supabase_url + '/auth/v1/authorize?' + urlencode({
                    'provider': 'google', 'redirect_to': self.callback_url(),
                    'code_challenge': challenge, 'code_challenge_method': 's256'})
            return cookie(RedirectResponse(url, headers=BROWSER_HEADERS), LOGIN, state, 300)

        @app.get('/_commons/callback')
        async def callback(request: Request, code: str = ''):
            if self.host(request) != self.settings.portal or not code or len(code) > 4096:
                raise HTTPException(400, 'Invalid sign-in callback')
            pending = self.pending.get(request.cookies.get(LOGIN, ''), consume=True)
            if not pending or 'verifier' not in pending:
                raise HTTPException(400, 'Sign-in expired; start again')
            tokens = await answer_within(ANSWER_S, self.exchange_code, code, pending['verifier'], pending.get('client_id'))
            session = self.new_session(self.settings.portal, **tokens)
            destination = '/'
            app_state = pending.get('app_state')
            if app_state is None:
                destination = '/manage'
            continuation = self.pending.get(app_state) if isinstance(app_state, str) else None
            if continuation and continuation.get('host'):
                destination = '/_commons/authorize?' + urlencode({
                    'target': continuation['host'], 'state': app_state,
                })
            response = self.session_cookie(RedirectResponse(destination, status_code=303, headers=BROWSER_HEADERS), session)
            response.delete_cookie(LOGIN, path='/', secure=True, httponly=True, samesite='lax')
            return response

        @app.get('/_commons/authorize')
        def authorize(request: Request, target: str, state: str):
            if self.host(request) != self.settings.portal:
                raise HTTPException(400, 'Use the Apps sign-in page')
            pending = self.pending.get(state)
            if not pending or pending.get('host') != target:
                raise HTTPException(400, 'Sign-in expired; reopen the app')
            host = pending['host']
            session = self.session(request)
            if not self.browser_user(request, session):
                return RedirectResponse('/_commons/login?' + urlencode({'app_state': state}), headers=BROWSER_HEADERS)
            ticket = self.tickets.put({'host': host, 'state': state, 'family': session['family']}, 60)
            client = pending.get('client')
            complete_url = (self.native_callback(host, client) if client
                            else self.settings.url(host) + '/_commons/complete')
            return RedirectResponse(complete_url + '?' + urlencode({'code': ticket}), status_code=303, headers=BROWSER_HEADERS)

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
            key = self.new_session(host, None, entry['family'])
            response = self.session_cookie(RedirectResponse('/', status_code=303, headers=BROWSER_HEADERS), key)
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
            token = await answer_within(ANSWER_S, self.redeem_tester_code, host, code, client_ip)
            key = self.new_session(host, token)
            response = self.session_cookie(JSONResponse({'ok': True, 'redirect': '/'}, headers=BROWSER_HEADERS), key)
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
                self.sessions.close(key)
            if session and host == self.settings.portal:
                family = session['family']
                # Live family checks also reject a ticket/session issued by an
                # in-flight request after this deletion. Snapshot deletion alone
                # would race a slow upstream user verification.
                self.sessions.close_family(family)
                self.tickets.delete_where(lambda entry: entry.get('family') == family)
            if host == self.settings.portal and request.query_params.get("return_to_portal") == "1":
                response = RedirectResponse("/", status_code=303, headers=BROWSER_HEADERS)
            else:
                response = Response(status_code=204, headers=BROWSER_HEADERS)
            response.delete_cookie(SESSION, path='/', secure=True, httponly=True, samesite='lax')
            return response
