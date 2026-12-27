#!/usr/bin/env python3
"""Connect this computer to a Cozy Commons test account, then sign in as it.

Connect once. It prints a link and a code; the owner opens the link on any
device and taps Allow. The key is saved here (chmod 600) and never printed.

  python3 scripts/cozy-tester.py connect
  python3 scripts/cozy-tester.py connect --account "Player 1" --account "Player 2"

Then get a five-minute, single-use sign-in link or an API token:

  python3 scripts/cozy-tester.py --target sprout
  python3 scripts/cozy-tester.py --target commons --next /fridge
  python3 scripts/cozy-tester.py --account "Player 1" --target commons --next /arcade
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
from urllib.parse import urlsplit
import urllib.request

DEFAULT_API_URL = 'https://api.cozycommons.dev'
DEFAULT_KEY_FILE = Path.home() / '.config' / 'cozy-commons' / 'tester.key'
ACCOUNTS_DIR = DEFAULT_KEY_FILE.parent / 'testers'
DEFAULT_KEY_ENV_VARS = ('COZYCOMMONS_TESTER_KEY', 'COZY_TESTER_KEY')


def _validate_key(raw: str, source: str) -> str:
    cleaned = raw.strip()
    if not cleaned.startswith('cct_'):
        raise SystemExit(f'{source} does not contain a valid cct_ test account key.')
    return cleaned


def _read_key_env(env_name: str) -> str:
    raw = os.environ.get(env_name, '').strip()
    if not raw:
        raise SystemExit(f'Environment variable {env_name} is not set.')
    return _validate_key(raw, f'Environment variable {env_name}')


def _read_key(path: Path) -> str:
    if not path.is_file():
        raise SystemExit(
            f'This computer is not connected yet (no key at {path}).\n'
            'Run: python3 scripts/cozy-tester.py connect'
        )
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        print(f'Warning: {path} is readable by group/others (mode {oct(mode)}); run: chmod 600 "{path}"', file=sys.stderr)
    return _validate_key(path.read_text(encoding='utf-8'), f'File {path}')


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


def _validate_api_url(raw: str) -> str:
    cleaned = raw.strip().rstrip('/')
    parsed = urlsplit(cleaned)
    loopback = parsed.hostname in {'localhost', '127.0.0.1', '::1'}
    if parsed.scheme != 'https' and not (parsed.scheme == 'http' and loopback):
        raise SystemExit('COZY_API_URL / --api-url must use https:// (http:// is allowed only for loopback).')
    if not parsed.netloc or parsed.username or parsed.password:
        raise SystemExit('Invalid --api-url.')
    return cleaned


def _post(api_url: str, path: str, payload: dict, key: str | None = None) -> dict:
    req = urllib.request.Request(
        _validate_api_url(api_url) + path,
        data=json.dumps(payload).encode('utf-8'),
        method='POST',
        headers={
            **({'Authorization': f'Bearer {key}'} if key else {}),
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'cozy-tester',
        },
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode('utf-8'))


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


def _account_key_file(label: str) -> Path:
    slug = re.sub(r'[^a-z0-9]+', '-', label.lower()).strip('-')
    if not slug:
        raise SystemExit('An account name needs a letter or a digit.')
    return ACCOUNTS_DIR / f'{slug}.key'


def _save_private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fresh = path.with_name(f'.{path.name}.{os.getpid()}')
    fd = os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        handle.write(text + '\n')
    os.replace(fresh, path)


def connect(*, api_url: str, key_file: Path, accounts: list[str], name: str, replace: bool) -> None:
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
            replaced = any(path.exists() for path in files.values())
            for path, account in zip(files.values(), answer['accounts']):
                _save_private(path, account['agent_key'])
                print(f"Connected as {account['label']}. Key saved to {path}.")
            if replaced:
                print('An old key still works until its owner taps Disconnect next to it in Test accounts.')
            return
        if answer['status'] != 'waiting':
            raise SystemExit({
                'denied': 'Not allowed.',
                'full': f"{answer.get('label')} has too many computers. Disconnect one, then try again.",
            }.get(answer['status'], 'The link expired. Run connect again for a new one.'))
    raise SystemExit('The link expired. Run connect again for a new one.')


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Connect this computer to a test account, or sign in as it.')
    parser.add_argument('command', nargs='?', choices=('connect',), help='Ask the owner to allow this computer.')
    parser.add_argument('--account', action='append', default=[], metavar='LABEL',
                        help='Which test account. With connect, repeat it to get up to four with one link.')
    parser.add_argument('--name', default=socket.gethostname().split('.')[0][:40] or 'Computer',
                        help='With connect: what to call this computer (default its host name).')
    parser.add_argument('--replace', action='store_true', help='With connect: replace the saved key.')
    parser.add_argument('--target', default='sprout', help='Destination: sprout, commons, workout, chefs, or any Cozy App slug.')
    parser.add_argument('--mode', choices=('link', 'token'), default='link', help='Return a 5-min single-use browser sign-in link or an API bearer token.')
    parser.add_argument('--next', dest='next_path', default=None, help='Optional relative path when --target commons (e.g. /fridge).')
    parser.add_argument('--key-file', default=None,
                        help='Path to file holding the cct_ key (default ~/.config/cozy-commons/tester.key).')
    parser.add_argument('--key-env', default=None, metavar='VAR',
                        help='Environment variable holding the cct_ key (e.g. COZYCOMMONS_TESTER_KEY).')
    parser.add_argument('--api-url', default=os.environ.get('COZY_API_URL', DEFAULT_API_URL),
                        help=f'Commons API origin (default {DEFAULT_API_URL}).')
    parser.add_argument('--out', default=None, help='Write the resulting link or token to this file (mode 0600) instead of stdout.')
    parser.add_argument('--json', dest='as_json', action='store_true', help='Print full JSON response.')
    args = parser.parse_args(argv)

    env_key_file = os.environ.get('COZY_TESTER_KEY_FILE')
    explicit_key_file = args.key_file is not None or bool(env_key_file)
    key_file = Path(args.key_file or env_key_file or str(DEFAULT_KEY_FILE)).expanduser()
    if args.command == 'connect':
        connect(api_url=args.api_url, key_file=key_file, accounts=args.account, name=args.name, replace=args.replace)
        return 0
    if len(args.account) > 1:
        parser.error('Sign in as one --account at a time.')
    if args.account:
        key_file = _account_key_file(args.account[0])

    key = _resolve_key(
        key_file=key_file,
        key_env=args.key_env,
        explicit_key_file=explicit_key_file,
        has_account=bool(args.account),
    )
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
        out_path.parent.mkdir(parents=True, exist_ok=True)
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_NOFOLLOW', 0)
        fd = os.open(out_path, flags, 0o600)
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(output + '\n')
        print(f'Wrote {args.mode} for {result.get("label") or "test account"} to {out_path}', file=sys.stderr)
    else:
        print(output)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
