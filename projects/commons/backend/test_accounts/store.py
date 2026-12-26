"""Persistence and Supabase session minting for isolated test accounts."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import logging
import re
import secrets
from typing import Any
from urllib.parse import urlencode, urlsplit
from uuid import UUID

import httpx
from postgrest.exceptions import APIError

from commons_account import profile as commons_profile

logger = logging.getLogger(__name__)

AGENT_KEY_PREFIX = 'cct_'
TESTER_EMAIL_DOMAIN = 'testers.cozycommons.invalid'
SIGNIN_CODE_TTL_SECONDS = 300
MAX_TEST_ACCOUNTS_PER_OWNER = 10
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


def normalize_label(raw: str) -> str:
    cleaned = ' '.join(raw.strip().split()) if isinstance(raw, str) else ''
    if not cleaned or len(cleaned) > LABEL_MAX_LENGTH:
        raise TestAccountError(422, f'Name must be 1–{LABEL_MAX_LENGTH} characters.')
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise TestAccountError(422, 'Name contains unsupported characters.')
    return cleaned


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


class TestAccountStore:
    def __init__(self, client: Any):
        self.client = client

    def list_for_owner(self, owner_user_id: str) -> list[dict[str, Any]]:
        rows = (
            self.client.table('commons_test_accounts')
            .select('id,owner_user_id,test_user_id,label,created_at,last_used_at,fridge_access')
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
        test_user_ids = [row['test_user_id'] for row in rows]

        token_rows = (
            self.client.table('commons_test_account_tokens')
            .select('test_account_id,token_prefix,created_at,last_used_at')
            .in_('test_account_id', account_ids)
            .is_('revoked_at', 'null')
            .order('created_at', desc=True)
            .execute()
            .data
            or []
        )
        active_tokens: dict[str, dict[str, Any]] = {}
        for tok in token_rows:
            active_tokens.setdefault(tok['test_account_id'], tok)

        profiles = commons_profile.shared_profiles(self.client, test_user_ids)

        grant_rows = (
            self.client.table('fridge_library_grants')
            .select('grantee_user_id,library_id,expires_at')
            .eq('owner_user_id', owner_user_id)
            .in_('grantee_user_id', test_user_ids)
            .is_('revoked_at', 'null')
            .execute()
            .data
            or []
        )
        now = now_utc()
        grant_counts: dict[str, int] = {}
        for grant in grant_rows:
            expires_at = grant.get('expires_at')
            if expires_at:
                try:
                    if datetime.fromisoformat(expires_at.replace('Z', '+00:00')) <= now:
                        continue
                except ValueError:
                    continue
            uid = grant['grantee_user_id']
            grant_counts[uid] = grant_counts.get(uid, 0) + 1

        result = []
        for row in rows:
            tok = active_tokens.get(row['id'])
            prof = profiles.get(row['test_user_id'], {})
            result.append({
                'id': row['id'],
                'test_user_id': row['test_user_id'],
                'label': row['label'],
                'username': prof.get('username'),
                'created_at': row['created_at'],
                'last_used_at': row.get('last_used_at'),
                'has_active_key': tok is not None,
                'key_prefix': tok['token_prefix'] if tok else None,
                'key_last_used_at': tok.get('last_used_at') if tok else None,
                'shared_library_count': grant_counts.get(row['test_user_id'], 0),
                'fridge_access': row['fridge_access'],
            })
        return result

    def list_active_brief(self, owner_user_id: str) -> list[dict[str, str]]:
        rows = (
            self.client.table('commons_test_accounts')
            .select('test_user_id,label')
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .order('created_at', desc=True)
            .execute()
            .data
            or []
        )
        return [{'user_id': row['test_user_id'], 'label': row['label']} for row in rows]

    def get_owned_active(self, owner_user_id: str, account_id: str) -> dict[str, Any] | None:
        rows = (
            self.client.table('commons_test_accounts')
            .select('id,owner_user_id,test_user_id,label,created_at,last_used_at')
            .eq('id', account_id)
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .limit(1)
            .execute()
            .data
            or []
        )
        return rows[0] if rows else None

    def create_account(self, owner_user_id: str, raw_label: str) -> tuple[dict[str, Any], str]:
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
                    'fridge_access': 'all',
                })
                .execute()
                .data[0]
            )
            profile_row = commons_profile.own_profile(self.client, created_auth)
            prefixed_handle = f'tester-{secrets.token_hex(4)}'
            try:
                profile_row = commons_profile.update_profile(
                    self.client, test_user_id, {'username': prefixed_handle}, user=created_auth
                )
            except Exception:
                logger.warning('Could not set prefixed tester username for %s', test_user_id)
            raw_key, key_hash, key_prefix = _new_agent_key()
            self.client.table('commons_test_account_tokens').insert({
                'test_account_id': account_row['id'],
                'owner_user_id': owner_user_id,
                'token_hash': key_hash,
                'token_prefix': key_prefix,
            }).execute()
        except Exception:
            try:
                self.client.auth.admin.delete_user(test_user_id)
            except Exception:
                logger.warning('Failed cleaning up orphaned test auth user %s', test_user_id)
            raise TestAccountError(503, 'Could not save the test account.') from None

        summary = {
            'id': account_row['id'],
            'test_user_id': test_user_id,
            'label': label,
            'username': profile_row.get('username'),
            'created_at': account_row['created_at'],
            'last_used_at': None,
            'has_active_key': True,
            'key_prefix': key_prefix,
            'key_last_used_at': None,
            'shared_library_count': self.share_fridge(account_row['id']),
            'fridge_access': 'all',
        }
        return summary, raw_key

    def share_fridge(self, account_id: str) -> int:
        """Add the owner's newer libraries to an account that reads everything. Signing in must not wait on Fridge."""
        try:
            return self._share_fridge(account_id)
        except (httpx.HTTPError, APIError):
            logger.warning('Could not share Fridge with test account %s', account_id, exc_info=True)
            return 0

    def _share_fridge(self, account_id: str) -> int:
        added = self.client.rpc('commons_share_fridge_with_test_account', {'p_test_account_id': account_id}).execute().data
        return int(added or 0)

    def set_fridge_access(self, owner_user_id: str, account_id: str, everything: bool) -> dict[str, str]:
        if not self.get_owned_active(owner_user_id, account_id):
            raise TestAccountError(404, 'Test account not found.')
        access = 'all' if everything else 'chosen'
        (
            self.client.table('commons_test_accounts')
            .update({'fridge_access': access})
            .eq('id', account_id)
            .eq('owner_user_id', owner_user_id)
            .execute()
        )
        if everything:
            self._share_fridge(account_id)
        return {'fridge_access': access}

    def rotate_key(self, owner_user_id: str, account_id: str) -> dict[str, str]:
        account = self.get_owned_active(owner_user_id, account_id)
        if not account:
            raise TestAccountError(404, 'Test account not found.')
        moment = iso_utc(now_utc())
        (
            self.client.table('commons_test_account_tokens')
            .update({'revoked_at': moment})
            .eq('test_account_id', account_id)
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .execute()
        )
        raw_key, key_hash, key_prefix = _new_agent_key()
        self.client.table('commons_test_account_tokens').insert({
            'test_account_id': account_id,
            'owner_user_id': owner_user_id,
            'token_hash': key_hash,
            'token_prefix': key_prefix,
        }).execute()
        return {'agent_key': raw_key, 'key_prefix': key_prefix}

    def revoke_keys(self, owner_user_id: str, account_id: str) -> None:
        account = self.get_owned_active(owner_user_id, account_id)
        if not account:
            raise TestAccountError(404, 'Test account not found.')
        moment = iso_utc(now_utc())
        (
            self.client.table('commons_test_account_tokens')
            .update({'revoked_at': moment})
            .eq('test_account_id', account_id)
            .eq('owner_user_id', owner_user_id)
            .is_('revoked_at', 'null')
            .execute()
        )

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
        """Revoke all active test accounts and delete their Auth users when an admin is demoted."""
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
