#!/usr/bin/env python3
"""Connect this computer to a Cozy Commons test account or fungible tester pool, then sign in.

Connect once. It prints a link and a code; the owner opens the link on any
device and taps Allow. The key is saved here (chmod 600) and never printed.

  python3 scripts/cozy-tester.py connect --pool
  python3 scripts/cozy-tester.py connect
  python3 scripts/cozy-tester.py connect --count 4
  python3 scripts/cozy-tester.py connect --account "Player 1" --account "Player 2"

Then get a five-minute, single-use sign-in link, an API token, or a multi-player roster:

  python3 scripts/cozy-tester.py --target sprout
  python3 scripts/cozy-tester.py --target commons --next /fridge
  python3 scripts/cozy-tester.py --account "Crispy Mango" --target commons --next /arcade
  python3 scripts/cozy-tester.py --roster 4 --mode token
  python3 scripts/cozy-tester.py pool list
  python3 scripts/cozy-tester.py pool delete <account-id>
  python3 scripts/cozy-tester.py --key-env COZYCOMMONS_TESTER_KEY --target chefs
  python3 scripts/cozy-tester.py --mode token --out /tmp/tester-token.txt
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
from pathlib import Path
import re
import socket
import stat
import sys
import time
import urllib.error
from urllib.parse import quote, urlsplit
import urllib.request

DEFAULT_API_URL = 'https://api.cozycommons.dev'
DEFAULT_KEY_FILE = Path.home() / '.config' / 'cozy-commons' / 'tester.key'
DEFAULT_POOL_KEY_FILE = DEFAULT_KEY_FILE.parent / 'tester-pool.key'
ACCOUNTS_DIR = DEFAULT_KEY_FILE.parent / 'testers'
DEFAULT_KEY_ENV_VARS = ('COZYCOMMONS_TESTER_KEY', 'COZY_TESTER_KEY')
DEFAULT_POOL_KEY_ENV_VARS = ('COZYCOMMONS_TESTER_POOL_KEY', 'COZY_TESTER_POOL_KEY')
MAX_ACCOUNTS = 20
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


def _check_permissions(path: Path) -> None:
    if os.name == 'nt':
        return
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        print(f'Warning: {path} is readable by group/others (mode {oct(mode)}); run: chmod 600 "{path}"', file=sys.stderr)


def _validate_key(raw: str, source: str, *, allow_pool: bool = False) -> str:
    cleaned = raw.strip()
    if cleaned.startswith('cct_') or (allow_pool and cleaned.startswith('cctp_')):
        return cleaned
    expected = 'cct_ or cctp_' if allow_pool else 'cct_'
    raise SystemExit(f'{source} does not contain a valid {expected} test account key.')


def _validate_pool_key(raw: str, source: str) -> str:
    cleaned = raw.strip()
    if not cleaned.startswith('cctp_'):
        raise SystemExit(f'{source} does not contain a valid cctp_ tester pool key.')
    return cleaned


def _read_key_env(env_name: str, *, allow_pool: bool = False) -> str:
    raw = os.environ.get(env_name, '').strip()
    if not raw:
        raise SystemExit(f'Environment variable {env_name} is not set.')
    return _validate_key(raw, f'Environment variable {env_name}', allow_pool=allow_pool)


def _read_key(path: Path, *, allow_pool: bool = False) -> str:
    if not path.is_file():
        raise SystemExit(
            f'This computer is not connected yet (no key at {path}).\n'
            'Run: python3 scripts/cozy-tester.py connect --pool'
        )
    _check_permissions(path)
    return _validate_key(path.read_text(encoding='utf-8'), f'File {path}', allow_pool=allow_pool)


def _read_pool_key(path: Path) -> str:
    if not path.is_file():
        raise SystemExit(
            f'This computer does not have a tester pool key yet (no key at {path}).\n'
            'Run: python3 scripts/cozy-tester.py connect --pool'
        )
    _check_permissions(path)
    return _validate_pool_key(path.read_text(encoding='utf-8'), f'File {path}')


def _resolve_key(*, key_file: Path, key_env: str | None, explicit_key_file: bool, has_account: bool) -> str:
    if key_env:
        return _read_key_env(key_env)
    if key_file.is_file() or explicit_key_file or has_account:
        return _read_key(key_file)
    for env_name in DEFAULT_KEY_ENV_VARS:
        raw = os.environ.get(env_name, '').strip()
        if raw:
            return _validate_key(raw, f'Environment variable {env_name}')
    return _read_key(key_file)


def _has_pool_key(*, pool_key_file: Path | None = None) -> bool:
    target = pool_key_file or DEFAULT_POOL_KEY_FILE
    if target.is_file():
        return True
    return any(os.environ.get(env_name, '').strip() for env_name in DEFAULT_POOL_KEY_ENV_VARS)


def _resolve_pool_key(*, key_file: Path | None, key_env: str | None) -> str:
    if key_env:
        raw = os.environ.get(key_env, '').strip()
        if not raw:
            raise SystemExit(f'Environment variable {key_env} is not set.')
        return _validate_pool_key(raw, f'Environment variable {key_env}')
    if key_file is not None:
        return _read_pool_key(key_file)
    if DEFAULT_POOL_KEY_FILE.is_file():
        return _read_pool_key(DEFAULT_POOL_KEY_FILE)
    for env_name in DEFAULT_POOL_KEY_ENV_VARS:
        raw = os.environ.get(env_name, '').strip()
        if raw:
            return _validate_pool_key(raw, f'Environment variable {env_name}')
    return _read_pool_key(DEFAULT_POOL_KEY_FILE)


def _validate_api_url(raw: str) -> str:
    cleaned = raw.strip().rstrip('/')
    parsed = urlsplit(cleaned)
    loopback = parsed.hostname in {'localhost', '127.0.0.1', '::1'}
    if parsed.scheme != 'https' and not (parsed.scheme == 'http' and loopback):
        raise SystemExit('COZY_API_URL / --api-url must use https:// (http:// is allowed only for loopback).')
    if not parsed.netloc or parsed.username or parsed.password:
        raise SystemExit('Invalid --api-url.')
    return cleaned


def _request(api_url: str, method: str, path: str, payload: dict | None = None, key: str | None = None) -> dict | None:
    body = json.dumps(payload).encode('utf-8') if payload is not None else None
    headers = {
        **({'Authorization': f'Bearer {key}'} if key else {}),
        **({'Content-Type': 'application/json'} if body is not None else {}),
        'Accept': 'application/json',
        'User-Agent': 'cozy-tester',
    }
    req = urllib.request.Request(_validate_api_url(api_url) + path, data=body, method=method, headers=headers)
    with urllib.request.urlopen(req, timeout=15) as resp:
        raw = resp.read().decode('utf-8')
        return json.loads(raw) if raw.strip() else None


def _post(api_url: str, path: str, payload: dict, key: str | None = None) -> dict:
    return _request(api_url, 'POST', path, payload, key) or {}


def _refused(err: urllib.error.HTTPError) -> str:
    try:
        detail = json.loads(err.read().decode('utf-8')).get('detail')
    except (ValueError, AttributeError):
        detail = None
    return f'HTTP {err.code}: {detail}' if isinstance(detail, str) else f'HTTP {err.code}'


def exchange(*, api_url: str, key: str, target: str, mode: str, next_path: str | None = None) -> dict:
    payload = {'target': target, 'mode': mode, **({'next': next_path} if next_path else {})}
    try:
        return _post(api_url, '/account/test-accounts/exchange', payload, key)
    except urllib.error.HTTPError as err:
        raise SystemExit(f'Could not sign in ({_refused(err)})') from None
    except urllib.error.URLError as err:
        raise SystemExit(f'Could not reach {api_url}: {err.reason}') from None


def pool_exchange(
    *,
    api_url: str,
    key: str,
    target: str,
    mode: str,
    label: str | None = None,
    next_path: str | None = None,
) -> dict:
    payload: dict[str, object] = {'target': target, 'mode': mode}
    if label is not None:
        payload['label'] = label
    if next_path:
        payload['next'] = next_path
    try:
        return _post(api_url, '/account/test-accounts/pool/exchange', payload, key)
    except urllib.error.HTTPError as err:
        raise SystemExit(f'Could not sign in ({_refused(err)})') from None
    except urllib.error.URLError as err:
        raise SystemExit(f'Could not reach {api_url}: {err.reason}') from None


def pool_list(*, api_url: str, key: str) -> list[dict]:
    try:
        data = _request(api_url, 'GET', '/account/test-accounts/pool/accounts', None, key) or {}
        return data.get('test_accounts') or []
    except urllib.error.HTTPError as err:
        raise SystemExit(f'Could not list pool accounts ({_refused(err)})') from None
    except urllib.error.URLError as err:
        raise SystemExit(f'Could not reach {api_url}: {err.reason}') from None


def pool_delete(*, api_url: str, key: str, account_id: str) -> None:
    try:
        _request(api_url, 'DELETE', f'/account/test-accounts/pool/accounts/{quote(account_id, safe="")}', None, key)
    except urllib.error.HTTPError as err:
        raise SystemExit(f'Could not delete test account ({_refused(err)})') from None
    except urllib.error.URLError as err:
        raise SystemExit(f'Could not reach {api_url}: {err.reason}') from None


def _account_key_file(label: str) -> Path:
    slug = re.sub(r'[^a-z0-9]+', '-', label.lower()).strip('-')
    if not slug:
        raise SystemExit('An account name needs a letter or a digit.')
    return ACCOUNTS_DIR / f'{slug}.key'


def _save_private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fresh = path.with_name(f'.{path.name}.{os.getpid()}')
    fd = os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    if hasattr(os, 'fchmod'):
        os.fchmod(fd, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        handle.write(text + '\n')
    os.replace(fresh, path)


def _write_output(out_path: Path, output: str) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(out_path, flags, 0o600)
    if hasattr(os, 'fchmod'):
        os.fchmod(fd, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        handle.write(output + '\n')


def _poll_until_connected(api_url: str, ask: dict) -> dict:
    print(f"Open this link and tap Allow:\n  {ask['approve_url']}\n\nCheck that it shows this code: {ask['code']}\n\n"
          f"Waiting up to {ask['expires_in_seconds'] // 60} minutes...", flush=True)
    until = time.monotonic() + ask['expires_in_seconds']
    while time.monotonic() < until:
        time.sleep(ask['poll_seconds'])
        try:
            answer = _post(api_url, '/account/test-accounts/connect/poll', {'secret': ask['secret']})
        except urllib.error.HTTPError as err:
            if err.code < 500 and err.code != 429:
                raise SystemExit(f'Could not connect ({_refused(err)})') from None
            continue
        except (OSError, http.client.HTTPException, ValueError):
            continue
        if answer['status'] == 'connected':
            return answer
        if answer['status'] != 'waiting':
            raise SystemExit({
                'denied': 'Not allowed.',
                'full': f"{answer.get('label')} has too many computers. Disconnect one, then try again.",
            }.get(answer['status'], 'The link expired. Run connect again for a new one.'))
    raise SystemExit('The link expired. Run connect again for a new one.')


def connect(
    *,
    api_url: str,
    key_file: Path,
    accounts: list[str],
    name: str,
    replace: bool,
    pool: bool = False,
    count: int | None = None,
    pool_key_file: Path | None = None,
) -> None:
    if pool:
        if accounts or count is not None:
            raise SystemExit('Cannot combine --pool with --account or --count.')
        target_path = pool_key_file or DEFAULT_POOL_KEY_FILE
        if target_path.exists() and not replace:
            print(f'Already connected to a tester pool ({target_path}). Add --replace to connect again.')
            return
        try:
            ask = _post(api_url, '/account/test-accounts/connect', {'name': name, 'pool': True})
        except urllib.error.HTTPError as err:
            raise SystemExit(f'Could not start ({_refused(err)})') from None
        except urllib.error.URLError as err:
            raise SystemExit(f'Could not reach {api_url}: {err.reason}') from None
        answer = _poll_until_connected(api_url, ask)
        replaced = target_path.exists()
        _save_private(target_path, answer['pool_key'])
        print(f"Connected tester pool ({answer.get('name') or name}). Key saved to {target_path}.")
        if replaced:
            print('An old pool key still works until its owner taps Disconnect next to it in Test accounts.')
        return

    if count is not None:
        if accounts:
            raise SystemExit('Cannot combine --count with --account.')
        if not 1 <= count <= MAX_ACCOUNTS:
            raise SystemExit(f'--count must be between 1 and {MAX_ACCOUNTS}.')
        accounts = list(FUN_PERSONA_NAMES[:count])

    files = {label: _account_key_file(label) for label in accounts} if accounts else {None: key_file}
    if len(set(files.values())) < max(len(accounts), 1):
        raise SystemExit('Two of these account names are too alike.')
    for label, path in list(files.items()):
        if path.exists() and not replace:
            print(f'Already connected{f" as {label}" if label else ""} ({path}). Add --replace to connect again.')
            del files[label]
    if not files:
        return
    try:
        ask = _post(api_url, '/account/test-accounts/connect', {'name': name, 'accounts': [label for label in files if label]})
    except urllib.error.HTTPError as err:
        raise SystemExit(f'Could not start ({_refused(err)})') from None
    except urllib.error.URLError as err:
        raise SystemExit(f'Could not reach {api_url}: {err.reason}') from None
    answer = _poll_until_connected(api_url, ask)
    replaced = any(path.exists() for path in files.values())
    for path, account in zip(files.values(), answer['accounts']):
        _save_private(path, account['agent_key'])
        print(f"Connected as {account['label']}. Key saved to {path}.")
    if replaced:
        print('An old key still works until its owner taps Disconnect next to it in Test accounts.')


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Connect this computer to a test account or tester pool, or sign in.')
    parser.add_argument('command', nargs='*', help='connect, pool list, or pool delete <id>.')
    parser.add_argument('--pool', action='store_true', help='Connect or sign in using a fungible tester pool key (tester-pool.key).')
    parser.add_argument('--count', type=int, default=None, metavar='N',
                        help=f'With connect: pick N fun Cozy persona names (1-{MAX_ACCOUNTS}) in one link.')
    parser.add_argument('--roster', type=int, default=None, metavar='N',
                        help=f'Mint or reuse N fungible test accounts via the pool key (1-{MAX_ACCOUNTS}) and print a JSON array.')
    parser.add_argument('--account', action='append', default=[], metavar='LABEL',
                        help=f'Which test account. With connect, repeat up to {MAX_ACCOUNTS} times for one link.')
    parser.add_argument('--name', default=socket.gethostname().split('.')[0][:40] or 'Computer',
                        help='With connect: what to call this computer (default its host name).')
    parser.add_argument('--replace', action='store_true', help='With connect: replace the saved key.')
    parser.add_argument('--target', default='sprout', help='Destination: sprout, commons, workout, chefs, or any Cozy App slug.')
    parser.add_argument('--mode', choices=('link', 'token'), default='link', help='Return a 5-min single-use browser sign-in link or an API bearer token.')
    parser.add_argument('--next', dest='next_path', default=None, help='Optional relative path when --target commons (e.g. /fridge).')
    parser.add_argument('--key-file', default=None,
                        help='Path to file holding the cct_ or cctp_ key.')
    parser.add_argument('--key-env', default=None, metavar='VAR',
                        help='Environment variable holding the cct_ or cctp_ key.')
    parser.add_argument('--api-url', default=os.environ.get('COZY_API_URL', DEFAULT_API_URL),
                        help=f'Commons API origin (default {DEFAULT_API_URL}).')
    parser.add_argument('--out', default=None, help='Write the resulting link, token, or JSON to this file (mode 0600) instead of stdout.')
    parser.add_argument('--json', dest='as_json', action='store_true', help='Print full JSON response.')
    args = parser.parse_args(argv)

    env_key_file = os.environ.get('COZY_TESTER_KEY_FILE')
    explicit_key_file = args.key_file is not None or bool(env_key_file)
    key_file = Path(args.key_file or env_key_file or str(DEFAULT_KEY_FILE)).expanduser()
    explicit_pool_file = Path(args.key_file).expanduser() if args.key_file else None

    cmd = args.command
    if cmd == ['connect']:
        connect(
            api_url=args.api_url,
            key_file=key_file,
            accounts=args.account,
            name=args.name,
            replace=args.replace,
            pool=args.pool,
            count=args.count,
            pool_key_file=explicit_pool_file,
        )
        return 0
    if cmd == ['pool', 'list']:
        key = _resolve_pool_key(key_file=explicit_pool_file, key_env=args.key_env)
        accounts = pool_list(api_url=args.api_url, key=key)
        if args.as_json:
            print(json.dumps({'test_accounts': accounts}))
        elif not accounts:
            print('No active test accounts.')
        else:
            for acc in accounts:
                print(f"{acc['id']}  {acc['label']}  ({acc['test_user_id']})")
        return 0
    if len(cmd) == 3 and cmd[:2] == ['pool', 'delete']:
        key = _resolve_pool_key(key_file=explicit_pool_file, key_env=args.key_env)
        pool_delete(api_url=args.api_url, key=key, account_id=cmd[2])
        print(f'Deleted test account {cmd[2]}.')
        return 0
    if cmd:
        parser.error('Expected no command, "connect", "pool list", or "pool delete <id>".')

    if args.roster is not None:
        if args.account:
            parser.error('Cannot combine --roster with --account.')
        if not 1 <= args.roster <= MAX_ACCOUNTS:
            parser.error(f'--roster must be between 1 and {MAX_ACCOUNTS}.')
        key = _resolve_pool_key(key_file=explicit_pool_file, key_env=args.key_env)
        results = [
            pool_exchange(
                api_url=args.api_url,
                key=key,
                target=args.target,
                mode=args.mode,
                label=label,
                next_path=args.next_path,
            )
            for label in FUN_PERSONA_NAMES[:args.roster]
        ]
        output = json.dumps(results)
        if args.out:
            out_path = Path(args.out).expanduser()
            _write_output(out_path, output)
            print(f'Wrote {len(results)} {args.mode} entries to {out_path}', file=sys.stderr)
        else:
            print(output)
        return 0

    if len(args.account) > 1:
        parser.error('Sign in as one --account at a time.')

    use_pool = args.pool
    key: str | None = None
    if use_pool:
        key = _resolve_pool_key(key_file=explicit_pool_file, key_env=args.key_env)
    elif args.key_env:
        key = _read_key_env(args.key_env, allow_pool=True)
        use_pool = key.startswith('cctp_')
    elif explicit_key_file:
        key = _read_key(key_file, allow_pool=True)
        use_pool = key.startswith('cctp_')
    elif args.account:
        acc_file = _account_key_file(args.account[0])
        if acc_file.is_file():
            key = _read_key(acc_file)
        elif _has_pool_key():
            key = _resolve_pool_key(key_file=None, key_env=None)
            use_pool = True
        else:
            key = _resolve_key(key_file=acc_file, key_env=None, explicit_key_file=False, has_account=True)
    else:
        if key_file.is_file() or any(os.environ.get(env_name, '').strip() for env_name in DEFAULT_KEY_ENV_VARS):
            key = _resolve_key(key_file=key_file, key_env=None, explicit_key_file=False, has_account=False)
        elif _has_pool_key():
            key = _resolve_pool_key(key_file=None, key_env=None)
            use_pool = True
        else:
            key = _resolve_key(key_file=key_file, key_env=None, explicit_key_file=False, has_account=False)

    assert key is not None
    if use_pool:
        default_label = None if args.pool else 'Agent'
        result = pool_exchange(
            api_url=args.api_url,
            key=key,
            target=args.target,
            mode=args.mode,
            label=args.account[0] if args.account else default_label,
            next_path=args.next_path,
        )
    else:
        result = exchange(
            api_url=args.api_url,
            key=key,
            target=args.target,
            mode=args.mode,
            next_path=args.next_path,
        )

    if args.as_json:
        output = json.dumps(result)
    elif args.mode == 'link':
        output = result['sign_in_url']
    else:
        output = result['access_token']

    if args.out:
        out_path = Path(args.out).expanduser()
        _write_output(out_path, output)
        print(f'Wrote {args.mode} for {result.get("label") or "test account"} to {out_path}', file=sys.stderr)
    else:
        print(output)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
