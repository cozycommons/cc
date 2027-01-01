"""Persistence and Supabase session minting for isolated test accounts."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import logging
import re
import secrets
from typing import Any
from urllib.parse import urlencode, urlsplit
from uuid import UUID

import httpx

from commons_account import profile as commons_profile
from commons_roles import user_role

logger = logging.getLogger(__name__)

AGENT_KEY_PREFIX = 'cct_'
POOL_KEY_PREFIX = 'cctp_'
TESTER_EMAIL_DOMAIN = 'testers.cozycommons.invalid'
SIGNIN_CODE_TTL_SECONDS = 300
MAX_TEST_ACCOUNTS_PER_OWNER = 20
MAX_COMPUTERS_PER_ACCOUNT = 20
MAX_ACCOUNTS_PER_CONNECT = 20
MAX_POOL_COMPUTERS_PER_OWNER = 20
COMPUTER_NAME_MAX_LENGTH = 40
DEFAULT_LABEL = 'Agent'
FUN_PERSONA_NAMES: tuple[str, ...] = (
    'Crispy Mango',
    'Sleepy Otter',
    'Turbo Pancake',
    'Velvet Gecko',
    'Bouncy Pretzel',
    'Misty Badger',
    'Sunny Dumpling',
    'Cozy Lynx',
    'Fizzing Peach',
    'Nimble Fox',
    'Toasty Waffle',
    'Pebble Finch',
    'Maple Quokka',
    'Zesty Noodle',
    'Copper Panda',
    'Breezy Kiwi',
    'Polka Ferret',
    'Ginger Lemur',
    'Mossy Puffin',
    'Sparky Bagel',
)
CONNECT_TTL_SECONDS = 3600
CONNECT_POLL_SECONDS = 5
CONNECT_CLAIM_SECONDS = 60
MAX_WAITING_CONNECTS = 1000
CONNECT_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
CONNECT_CODE_RE = re.compile(rf'^[{CONNECT_ALPHABET}]{{8}}$')
CONNECT_SECRET_PREFIX = 'ccp_'
LABEL_MAX_LENGTH = 80
APP_SLUG_RE = re.compile(r'^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}$')
RESERVED_TARGET_SLUGS = frozenset({
    'account', 'admin', 'api', 'apps', 'arcade', 'assets', 'auth', 'cdn', 'chat', 'dice',
    'docs', 'fridge', 'help', 'login', 'logout', 'mail', 'static', 'status', 'support', 'trips', 'www',
})
HOST_RE = re.compile(r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$')


class TestAccountError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def hash_secret(value: str) -> str:
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def is_test_account_user(user: Any) -> bool:
    """Fast check against verified auth user metadata and synthetic email domain."""
    if user is None:
        return False
    app_metadata = getattr(user, 'app_metadata', None)
    if isinstance(app_metadata, dict) and app_metadata.get('commons_test_account') is True:
        return True
    email = getattr(user, 'email', None)
    if isinstance(email, str) and email.strip().lower().endswith('@' + TESTER_EMAIL_DOMAIN):
        return True
    return False


def is_test_account_in_db(client: Any, user_id: str) -> bool:
    """Authoritative database check for whether a user_id is a synthetic test account."""
    try:
        uid = str(UUID(str(user_id)))
    except ValueError:
        return False
    rows = (
        client.table('commons_test_accounts')
        .select('id')
        .eq('test_user_id', uid)
        .limit(1)
        .execute()
        .data
        or []
    )
    return bool(rows)


def normalize_label(raw: str, limit: int = LABEL_MAX_LENGTH) -> str:
    cleaned = ' '.join(raw.strip().split()) if isinstance(raw, str) else ''
    if not cleaned or len(cleaned) > limit:
        raise TestAccountError(422, f'Name must be 1–{limit} characters.')
    if not cleaned.isprintable():
        raise TestAccountError(422, 'Name contains unsupported characters.')
    return cleaned


def normalize_connect_code(raw: str) -> str:
    code = raw.replace('-', '').strip().upper()
    if not CONNECT_CODE_RE.fullmatch(code):
        raise TestAccountError(404, 'This request has expired. Ask your agent for a new link.')
    return code


def safe_next_path(raw: str | None) -> str | None:
    if raw is None or raw == '':
        return None
    if not isinstance(raw, str):
        raise TestAccountError(422, 'Invalid return path.')
    value = raw.strip()
    if (
        not value
        or len(value) > 256
        or not value.startswith('/')
        or value.startswith('//')
        or value.startswith('/\\')
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in value)
    ):
        raise TestAccountError(422, 'Invalid return path.')
    lowered = value.lower()
    if lowered == '/admin' or lowered.startswith('/admin/') or lowered.startswith('/account/tester-login'):
        raise TestAccountError(422, 'Invalid return path.')
    return value


def resolve_target(target: str, *, commons_origin: str, apps_domain: str) -> tuple[str, str]:
    cleaned = target.strip().lower() if isinstance(target, str) else ''
    parsed_commons = urlsplit(commons_origin.strip().rstrip('/'))
    if not parsed_commons.scheme or not parsed_commons.netloc:
        raise TestAccountError(503, 'Commons origin is not configured.')
    commons_base = f'{parsed_commons.scheme}://{parsed_commons.netloc}'
    commons_host = parsed_commons.netloc.lower()
    if cleaned == 'commons':
        return commons_host, f'{commons_base}/account/tester-login'
    if not APP_SLUG_RE.fullmatch(cleaned) or cleaned in RESERVED_TARGET_SLUGS:
        raise TestAccountError(422, 'Choose "commons" or a valid Cozy App slug.')
    domain = apps_domain.strip().lower().lstrip('.')
    if not domain or not HOST_RE.fullmatch(domain):
        raise TestAccountError(503, 'Apps domain is not configured.')
    target_host = f'{cleaned}.{domain}'
    return target_host, f'https://{target_host}/_commons/tester-login'


def build_sign_in_url(base_url: str, code: str, next_path: str | None = None) -> str:
    params = {'code': code}
    if next_path:
        params['next'] = next_path
    return f'{base_url}#{urlencode(params)}'


def verify_synthetic_auth_user(client: Any, test_user_id: str) -> str:
    """Confirm the target auth.users row is a synthetic test account and return its email."""
    try:
        auth_user = client.auth.admin.get_user_by_id(test_user_id).user
    except Exception:
        raise TestAccountError(503, 'Test account verification is temporarily unavailable.') from None
    if auth_user is None or str(getattr(auth_user, 'id', '')) != test_user_id:
        raise TestAccountError(403, 'Test account is no longer active.')
    if getattr(auth_user, 'is_anonymous', False):
        raise TestAccountError(403, 'Test account is invalid.')
    email = getattr(auth_user, 'email', None)
    app_metadata = getattr(auth_user, 'app_metadata', None)
    if (
        not isinstance(email, str)
        or not email.lower().endswith('@' + TESTER_EMAIL_DOMAIN)
        or not isinstance(app_metadata, dict)
        or app_metadata.get('commons_test_account') is not True
    ):
        raise TestAccountError(403, 'Sign-in is only allowed for synthetic test accounts.')
    return email


def mint_supabase_session(
    supabase_url: str,
    service_key: str,
    *,
    email: str,
    expected_user_id: str,
    http_client: Any = None,
) -> dict[str, Any]:
    """Mint a real Supabase GoTrue session for a synthetic test account without email delivery."""
    base = (supabase_url or '').strip().rstrip('/')
    if not base or not service_key:
        raise TestAccountError(503, 'Test account sign-in is not configured.')
    headers = {
        'apikey': service_key,
        'Authorization': f'Bearer {service_key}',
        'Content-Type': 'application/json',
    }
    own_client = http_client is None
    client = http_client or httpx.Client(timeout=10.0, follow_redirects=False)
    try:
        link_resp = client.post(
            f'{base}/auth/v1/admin/generate_link',
            headers=headers,
            json={'type': 'magiclink', 'email': email},
        )
        if link_resp.status_code != 200:
            logger.warning('Supabase generate_link failed for test account: status=%s', link_resp.status_code)
            raise TestAccountError(503, 'Could not start a test session. Check that Email auth is enabled in Supabase.')
        link_data = link_resp.json()
        hashed_token = link_data.get('hashed_token') or (link_data.get('properties') or {}).get('hashed_token')
        if not isinstance(hashed_token, str) or not hashed_token:
            raise TestAccountError(503, 'Could not generate a test session token.')

        verify_resp = client.post(
            f'{base}/auth/v1/verify',
            headers={'apikey': service_key, 'Content-Type': 'application/json'},
            json={'token_hash': hashed_token, 'type': 'magiclink'},
        )
        if verify_resp.status_code != 200:
            logger.warning('Supabase verify failed for test account: status=%s', verify_resp.status_code)
            raise TestAccountError(503, 'Could not verify the test session.')
        session_data = verify_resp.json()
    except TestAccountError:
        raise
    except (httpx.HTTPError, ValueError):
        raise TestAccountError(503, 'Authentication service is temporarily unavailable.') from None
    finally:
        if own_client:
            client.close()

    user_info = session_data.get('user') if isinstance(session_data, dict) else None
    actual_id = str(user_info.get('id', '')) if isinstance(user_info, dict) else ''
    access_token = session_data.get('access_token') if isinstance(session_data, dict) else None
    refresh_token = session_data.get('refresh_token') if isinstance(session_data, dict) else None
    expires_in = session_data.get('expires_in') if isinstance(session_data, dict) else None
    if actual_id != expected_user_id or not isinstance(access_token, str) or not access_token:
        raise TestAccountError(503, 'Test session identity mismatch.')
    return {
        'access_token': access_token,
        'refresh_token': refresh_token if isinstance(refresh_token, str) and refresh_token else None,
        'expires_in': int(expires_in) if isinstance(expires_in, int) else 3600,
    }


def _new_agent_key() -> tuple[str, str, str]:
    raw = AGENT_KEY_PREFIX + secrets.token_urlsafe(32)
    return raw, hash_secret(raw), raw[:12]


def _new_pool_key() -> tuple[str, str, str]:
    raw = POOL_KEY_PREFIX + secrets.token_urlsafe(32)
    return raw, hash_secret(raw), raw[:12]


class TestAccountStore:
    def __init__(self, client: Any):
        self.client = client

    def list_for_owner(self, owner_user_id: str) -> list[dict[str, Any]]:
        rows = (
            self.client.table('commons_test_accounts')
            .select('id,owner_user_id,test_user_id,label,opens_everything,created_at,last_used_at')
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .order('created_at', desc=True)
            .execute()
            .data
            or []
        )
        if not rows:
            return []
        account_ids = [row['id'] for row in rows]

        token_rows = (
            self.client.table('commons_test_account_tokens')
            .select('id,test_account_id,name,created_at,last_used_at')
            .in_('test_account_id', account_ids)
            .is_('revoked_at', 'null')
            .order('created_at', desc=True)
            .execute()
            .data
            or []
        )
        computers: dict[str, list[dict[str, Any]]] = {}
        for tok in token_rows:
            computers.setdefault(tok['test_account_id'], []).append(
                {key: tok.get(key) for key in ('id', 'name', 'created_at', 'last_used_at')})

        return [{
            'id': row['id'],
            'test_user_id': row['test_user_id'],
            'label': row['label'],
            'opens_everything': row['opens_everything'],
            'created_at': row['created_at'],
            'last_used_at': row.get('last_used_at'),
            'computers': computers.get(row['id'], []),
        } for row in rows]

    def list_active_brief(self, owner_user_id: str) -> list[dict[str, str]]:
        rows = (
            self.client.table('commons_test_accounts')
            .select('test_user_id,label,opens_everything')
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .order('created_at', desc=True)
            .execute()
            .data
            or []
        )
        return [{'user_id': row['test_user_id'], 'label': row['label'], 'opens_everything': row['opens_everything']}
                for row in rows]

    def get_owned_active(self, owner_user_id: str, account_id: str) -> dict[str, Any] | None:
        rows = (
            self.client.table('commons_test_accounts')
            .select('id,owner_user_id,test_user_id,label,opens_everything,created_at,last_used_at')
            .eq('id', account_id)
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .limit(1)
            .execute()
            .data
            or []
        )
        return rows[0] if rows else None

    def create_account(self, owner_user_id: str, raw_label: str, opens_everything: bool = True) -> dict[str, Any]:
        label = normalize_label(raw_label)
        existing = self.list_active_brief(owner_user_id)
        if len(existing) >= MAX_TEST_ACCOUNTS_PER_OWNER:
            raise TestAccountError(409, f'You can have at most {MAX_TEST_ACCOUNTS_PER_OWNER} active test accounts.')

        email = f'tester-{secrets.token_hex(12)}@{TESTER_EMAIL_DOMAIN}'
        try:
            created_auth = self.client.auth.admin.create_user({
                'email': email,
                'password': secrets.token_urlsafe(48),
                'email_confirm': True,
                'user_metadata': {'full_name': label},
                'app_metadata': {'commons_test_account': True, 'owner_user_id': owner_user_id},
            }).user
        except Exception:
            raise TestAccountError(503, 'Could not create the test account.') from None
        if not created_auth or not getattr(created_auth, 'id', None):
            raise TestAccountError(503, 'Could not create the test account.')
        test_user_id = str(UUID(str(created_auth.id)))

        try:
            account_row = (
                self.client.table('commons_test_accounts')
                .insert({
                    'owner_user_id': owner_user_id,
                    'test_user_id': test_user_id,
                    'label': label,
                    'opens_everything': opens_everything,
                })
                .execute()
                .data[0]
            )
            commons_profile.own_profile(self.client, created_auth)
            prefixed_handle = f'tester-{secrets.token_hex(4)}'
            try:
                commons_profile.update_profile(
                    self.client, test_user_id, {'username': prefixed_handle}, user=created_auth
                )
            except Exception:
                logger.warning('Could not set prefixed tester username for %s', test_user_id)
        except Exception:
            try:
                self.client.auth.admin.delete_user(test_user_id)
            except Exception:
                logger.warning('Failed cleaning up orphaned test auth user %s', test_user_id)
            raise TestAccountError(503, 'Could not save the test account.') from None

        return {
            'id': account_row['id'],
            'test_user_id': test_user_id,
            'label': label,
            'opens_everything': opens_everything,
            'created_at': account_row['created_at'],
            'last_used_at': None,
            'computers': [],
        }

    def set_opens_everything(self, owner_user_id: str, account_id: str, opens_everything: bool) -> None:
        changed = (
            self.client.table('commons_test_accounts')
            .update({'opens_everything': opens_everything})
            .eq('id', account_id)
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .execute()
            .data
        )
        if not changed:
            raise TestAccountError(404, 'Test account not found.')

    def add_key(self, owner_user_id: str, account_id: str, raw_name: str) -> dict[str, str]:
        name = normalize_label(raw_name, COMPUTER_NAME_MAX_LENGTH)
        account = self.get_owned_active(owner_user_id, account_id)
        if not account:
            raise TestAccountError(404, 'Test account not found.')
        live = (
            self.client.table('commons_test_account_tokens')
            .select('id')
            .eq('test_account_id', account_id)
            .is_('revoked_at', 'null')
            .execute()
            .data
            or []
        )
        if len(live) >= MAX_COMPUTERS_PER_ACCOUNT:
            raise TestAccountError(409, 'Too many computers are connected. Disconnect one first.')
        raw_key, key_hash, key_prefix = _new_agent_key()
        self.client.table('commons_test_account_tokens').insert({
            'test_account_id': account_id,
            'owner_user_id': owner_user_id,
            'token_hash': key_hash,
            'token_prefix': key_prefix,
            'name': name,
        }).execute()
        return {'agent_key': raw_key, 'name': name}

    def disconnect(self, owner_user_id: str, account_id: str, computer_id: str) -> None:
        revoked = (
            self.client.table('commons_test_account_tokens')
            .update({'revoked_at': iso_utc(now_utc())})
            .eq('id', computer_id)
            .eq('test_account_id', account_id)
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .execute()
            .data
        )
        if not revoked:
            raise TestAccountError(404, 'That computer is already disconnected.')

    def list_pools_for_owner(self, owner_user_id: str) -> list[dict[str, Any]]:
        rows = (
            self.client.table('commons_test_pool_tokens')
            .select('id,name,opens_everything,created_at,last_used_at')
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .order('created_at', desc=True)
            .execute()
            .data
            or []
        )
        return [{key: row.get(key) for key in ('id', 'name', 'opens_everything', 'created_at', 'last_used_at')}
                for row in rows]

    def revoke_pool(self, owner_user_id: str, pool_id: str) -> None:
        revoked = (
            self.client.table('commons_test_pool_tokens')
            .update({'revoked_at': iso_utc(now_utc())})
            .eq('id', pool_id)
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .execute()
            .data
        )
        if not revoked:
            raise TestAccountError(404, 'That agent pool is already disconnected.')

    def authenticate_pool_key(self, raw_key: str) -> dict[str, Any] | None:
        if (
            not isinstance(raw_key, str)
            or not raw_key.startswith(POOL_KEY_PREFIX)
            or not (20 <= len(raw_key) <= 128)
            or not raw_key.isascii()
        ):
            return None
        token_hash = hash_secret(raw_key)
        rows = (
            self.client.table('commons_test_pool_tokens')
            .select('id,owner_user_id,token_hash,name,opens_everything')
            .eq('token_hash', token_hash)
            .is_('revoked_at', 'null')
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows:
            return None
        row = rows[0]
        if not hmac.compare_digest(str(row.get('token_hash', '')), token_hash):
            return None
        if user_role(self.client, row['owner_user_id']) != 'admin':
            return None
        touched = (
            self.client.table('commons_test_pool_tokens')
            .update({'last_used_at': iso_utc(now_utc())})
            .eq('id', row['id'])
            .is_('revoked_at', 'null')
            .execute()
            .data
        )
        if not touched:
            return None
        return {
            'id': row['id'],
            'owner_user_id': row['owner_user_id'],
            'name': row['name'],
            'opens_everything': bool(row.get('opens_everything', True)),
        }

    def resolve_or_create_pool_account(
        self,
        owner_user_id: str,
        raw_label: str | None,
        *,
        opens_everything: bool = True,
    ) -> tuple[dict[str, Any], bool]:
        held = self._held(owner_user_id)
        if raw_label is not None:
            label = normalize_label(raw_label)
            by_name = {row['label'].casefold(): row for row in reversed(held)}
            existing = by_name.get(label.casefold())
            if existing:
                self._touch_account(existing['id'])
                return existing, False
            created = self.create_account(owner_user_id, label, opens_everything=opens_everything)
            self._touch_account(created['id'])
            return created, True

        used_names = {row['label'].casefold() for row in held}
        chosen = next((name for name in FUN_PERSONA_NAMES if name.casefold() not in used_names), None)
        if chosen is None:
            index = 1
            while f'cozy tester {index}' in used_names:
                index += 1
            chosen = f'Cozy Tester {index}'
        created = self.create_account(owner_user_id, chosen, opens_everything=opens_everything)
        self._touch_account(created['id'])
        return created, True

    def _touch_account(self, account_id: str) -> None:
        (
            self.client.table('commons_test_accounts')
            .update({'last_used_at': iso_utc(now_utc())})
            .eq('id', account_id)
            .is_('revoked_at', 'null')
            .execute()
        )

    def start_connect(self, raw_name: str, raw_accounts: list[str], *, pool: bool = False) -> dict[str, Any]:
        name = normalize_label(raw_name, COMPUTER_NAME_MAX_LENGTH)
        if pool and raw_accounts:
            raise TestAccountError(422, 'Pool connects cannot list specific accounts.')
        accounts = [] if pool else [normalize_label(label) for label in raw_accounts]
        if len({label.casefold() for label in accounts}) < len(accounts):
            raise TestAccountError(422, 'Give each test account a different name.')
        code = ''.join(secrets.choice(CONNECT_ALPHABET) for _ in range(8))
        secret = CONNECT_SECRET_PREFIX + secrets.token_urlsafe(32)
        params: dict[str, Any] = {
            'p_code': code, 'p_secret_hash': hash_secret(secret), 'p_name': name, 'p_accounts': accounts,
            'p_seconds': CONNECT_TTL_SECONDS, 'p_cap': MAX_WAITING_CONNECTS,
        }
        if pool:
            params['p_pool'] = True
        started = self.client.rpc('commons_start_test_connect', params).execute().data
        if started is not True:
            raise TestAccountError(503, 'Too many computers are waiting. Try again in a few minutes.')
        return {'code': f'{code[:4]}-{code[4:]}', 'secret': secret, 'name': name, 'pool': pool,
                'expires_in_seconds': CONNECT_TTL_SECONDS, 'poll_seconds': CONNECT_POLL_SECONDS}

    def claim_connect(self, raw_secret: str) -> dict[str, Any]:
        secret_hash = hash_secret(raw_secret)
        rows = (
            self.client.table('commons_test_connects')
            .select('pool')
            .eq('secret_hash', secret_hash)
            .limit(1)
            .execute()
            .data
            or []
        )
        if rows and rows[0].get('pool'):
            raw_key, key_hash, key_prefix = _new_pool_key()
            answer = self.client.rpc('commons_claim_test_pool_connect', {
                'p_secret_hash': secret_hash,
                'p_token_hash': key_hash,
                'p_token_prefix': key_prefix,
                'p_cap': MAX_POOL_COMPUTERS_PER_OWNER,
            }).execute().data
            if answer['status'] != 'connected':
                return answer
            return {'status': 'connected', 'pool': True, 'name': answer['name'], 'pool_key': raw_key}

        keys = [_new_agent_key() for _ in range(MAX_ACCOUNTS_PER_CONNECT)]
        answer = self.client.rpc('commons_claim_test_connect', {
            'p_secret_hash': secret_hash, 'p_token_hashes': [key_hash for _, key_hash, _ in keys],
            'p_token_prefixes': [prefix for _, _, prefix in keys], 'p_cap': MAX_COMPUTERS_PER_ACCOUNT,
        }).execute().data
        if answer['status'] != 'connected':
            return answer
        return {'status': 'connected', 'accounts': [
            {'label': label, 'agent_key': raw_key} for label, (raw_key, _, _) in zip(answer['labels'], keys)]}

    def find_connect(self, owner_user_id: str, raw_code: str) -> dict[str, Any]:
        """A request that still waits, or one this owner already allowed, with the labels in `allowed`."""
        code = normalize_connect_code(raw_code)
        rows = (
            self.client.table('commons_test_connects')
            .select('id,code,name,accounts,pool,allowed_ids,allowed_owner_id,answered_at,created_at,expires_at')
            .eq('code', code)
            .gt('expires_at', iso_utc(now_utc()))
            .limit(1)
            .execute()
            .data
        )
        if rows and not rows[0]['answered_at']:
            return {**rows[0], 'pool': bool(rows[0].get('pool')), 'allowed': None}
        if rows and rows[0].get('pool') and rows[0].get('allowed_owner_id') == owner_user_id:
            return {**rows[0], 'pool': True, 'allowed': True}
        if rows and rows[0]['allowed_ids']:
            mine = {row['id']: row['label'] for row in self._held(owner_user_id)}
            if all(account_id in mine for account_id in rows[0]['allowed_ids']):
                return {**rows[0], 'pool': False, 'allowed': [mine[account_id] for account_id in rows[0]['allowed_ids']]}
        raise TestAccountError(404, 'This request has expired or was already answered. Ask your agent for a new link.')

    def _held(self, owner_user_id: str) -> list[dict[str, Any]]:
        return (
            self.client.table('commons_test_accounts')
            .select('id,test_user_id,label,opens_everything')
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .order('created_at', desc=True)
            .execute()
            .data
            or []
        )

    def named_accounts(self, owner_user_id: str, names: list[str]) -> list[dict[str, Any] | None]:
        """This owner's account for each name, the newest if two share it, or None where Allow makes a new one."""
        by_name = {row['label'].casefold(): row for row in reversed(self._held(owner_user_id))}
        return [by_name.get(name.casefold()) for name in names]

    def answer_connect(self, owner_user_id: str, raw_code: str, allow: bool, account_id: str | None) -> list[str]:
        ask = self.find_connect(owner_user_id, raw_code)
        if ask.get('pool'):
            if ask['allowed']:
                if allow:
                    return []
                raise TestAccountError(409, 'You already allowed this. Disconnect it in Test accounts.')
            if allow and len(self.list_pools_for_owner(owner_user_id)) >= MAX_POOL_COMPUTERS_PER_OWNER:
                raise TestAccountError(
                    409,
                    f'You can connect at most {MAX_POOL_COMPUTERS_PER_OWNER} agent pools. '
                    'Disconnect one in Test accounts, then try again.',
                )
            answer: dict[str, Any] = {
                'answered_at': iso_utc(now_utc()),
                'allowed_owner_id': owner_user_id if allow else None,
            }
            if allow:
                time_to_claim = now_utc() + timedelta(seconds=CONNECT_CLAIM_SECONDS)
                answer['expires_at'] = iso_utc(max(datetime.fromisoformat(ask['expires_at']), time_to_claim))
            answered = (
                self.client.table('commons_test_connects')
                .update(answer)
                .eq('id', ask['id'])
                .is_('answered_at', 'null')
                .gt('expires_at', iso_utc(now_utc()))
                .execute()
                .data
            )
            if not answered:
                return self.answer_connect(owner_user_id, raw_code, allow, account_id)
            return []

        if ask['allowed']:
            if allow:
                return ask['allowed']
            raise TestAccountError(409, 'You already allowed this. Disconnect it in Test accounts.')
        accounts, made = [], []
        if allow and account_id and not ask['accounts']:
            account = self.get_owned_active(owner_user_id, account_id)
            if not account:
                raise TestAccountError(404, 'Test account not found.')
            accounts = [account]
        elif allow:
            wanted = ask['accounts'] or [DEFAULT_LABEL]
            found = self.named_accounts(owner_user_id, wanted)
            over = len(self.list_active_brief(owner_user_id)) + found.count(None) - MAX_TEST_ACCOUNTS_PER_OWNER
            if over > 0:
                raise TestAccountError(409, (
                    f'You can have {MAX_TEST_ACCOUNTS_PER_OWNER} test accounts. '
                    f'Delete {over} in Test accounts, then open this link again.'))
            for name, account in zip(wanted, found):
                if not account:
                    account = self.create_account(owner_user_id, name)
                    made.append(account)
                accounts.append(account)
        answer = {'answered_at': iso_utc(now_utc()), 'allowed_ids': [account['id'] for account in accounts] or None}
        if allow:
            time_to_claim = now_utc() + timedelta(seconds=CONNECT_CLAIM_SECONDS)
            answer['expires_at'] = iso_utc(max(datetime.fromisoformat(ask['expires_at']), time_to_claim))
        answered = (
            self.client.table('commons_test_connects')
            .update(answer)
            .eq('id', ask['id'])
            .is_('answered_at', 'null')
            .gt('expires_at', iso_utc(now_utc()))
            .execute()
            .data
        )
        if not answered:
            self._delete_spares(owner_user_id, ask['id'], made)
            return self.answer_connect(owner_user_id, raw_code, allow, account_id)
        return [account['label'] for account in accounts]

    def _delete_spares(self, owner_user_id: str, ask_id: str, made: list[dict[str, Any]]) -> None:
        """Another press answered first. It may have picked up accounts this one made, so only the rest go away."""
        rows = self.client.table('commons_test_connects').select('allowed_ids').eq('id', ask_id).execute().data
        kept = (rows[0]['allowed_ids'] or []) if rows else []
        for account in made:
            if account['id'] in kept:
                continue
            try:
                self.delete_account(owner_user_id, account['id'])
            except TestAccountError:
                logger.warning('Could not remove spare test account %s', account['id'])

    def issue_signin_code(
        self,
        test_account_id: str,
        target_host: str,
        issued_by_user_id: str | None,
    ) -> tuple[str, int]:
        raw_code = secrets.token_urlsafe(32)
        expires_at = now_utc() + timedelta(seconds=SIGNIN_CODE_TTL_SECONDS)
        self.client.table('commons_test_signin_tokens').insert({
            'test_account_id': test_account_id,
            'code_hash': hash_secret(raw_code),
            'target_host': target_host.lower(),
            'issued_by_user_id': issued_by_user_id,
            'expires_at': iso_utc(expires_at),
        }).execute()
        return raw_code, SIGNIN_CODE_TTL_SECONDS

    def consume_signin_code(self, raw_code: str, target_host: str) -> dict[str, Any] | None:
        if not isinstance(raw_code, str) or not (16 <= len(raw_code) <= 128) or not raw_code.isascii():
            return None
        result = self.client.rpc('commons_consume_test_signin_token', {
            'p_code_hash': hash_secret(raw_code),
            'p_target_host': target_host.strip().lower(),
        }).execute().data
        return result if isinstance(result, dict) else None

    def exchange_agent_key(self, raw_key: str) -> dict[str, Any] | None:
        if (
            not isinstance(raw_key, str)
            or not raw_key.startswith(AGENT_KEY_PREFIX)
            or not (20 <= len(raw_key) <= 128)
            or not raw_key.isascii()
        ):
            return None
        result = self.client.rpc('commons_exchange_test_account_token', {
            'p_token_hash': hash_secret(raw_key),
        }).execute().data
        return result if isinstance(result, dict) else None

    def _revoke_record(self, owner_user_id: str, account_id: str, test_user_id: str) -> None:
        moment = iso_utc(now_utc())
        (
            self.client.table('commons_test_accounts')
            .update({'revoked_at': moment})
            .eq('id', account_id)
            .eq('owner_user_id', owner_user_id)
            .execute()
        )
        (
            self.client.table('commons_test_account_tokens')
            .update({'revoked_at': moment})
            .eq('test_account_id', account_id)
            .is_('revoked_at', 'null')
            .execute()
        )
        (
            self.client.table('commons_test_signin_tokens')
            .delete()
            .eq('test_account_id', account_id)
            .execute()
        )
        # Revoke ALL Fridge grants to this synthetic user (not just one owner).
        (
            self.client.table('fridge_library_grants')
            .update({'revoked_at': moment})
            .eq('grantee_user_id', test_user_id)
            .is_('revoked_at', 'null')
            .execute()
        )

    def delete_account(self, owner_user_id: str, account_id: str) -> None:
        account = self.get_owned_active(owner_user_id, account_id)
        if not account:
            raise TestAccountError(404, 'Test account not found.')
        test_user_id = account['test_user_id']
        self._revoke_record(owner_user_id, account_id, test_user_id)
        try:
            self.client.auth.admin.delete_user(test_user_id)
        except Exception:
            logger.warning('Could not delete synthetic auth user %s after revocation', test_user_id)
            raise TestAccountError(
                503,
                'Revoked keys and shares, but could not remove the Auth session. Retry deletion shortly.',
            ) from None

    def revoke_all_for_owner(self, owner_user_id: str) -> None:
        """Revoke all active test accounts, pool tokens, and delete Auth users when an admin is demoted."""
        (
            self.client.table('commons_test_pool_tokens')
            .update({'revoked_at': iso_utc(now_utc())})
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .execute()
        )
        rows = (
            self.client.table('commons_test_accounts')
            .select('id,test_user_id')
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .execute()
            .data
            or []
        )
        for row in rows:
            self._revoke_record(owner_user_id, row['id'], row['test_user_id'])
            try:
                self.client.auth.admin.delete_user(row['test_user_id'])
            except Exception:
                logger.warning('Could not delete synthetic auth user %s on owner demotion', row['test_user_id'])
