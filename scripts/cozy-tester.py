#!/usr/bin/env python3
"""Exchange a local Cozy Commons test-account key for a short-lived sign-in link or token.

Reads the revocable tester key (cct_...) from a private local file (default
~/.config/cozy-commons/tester.key, chmod 600) so the secret never appears on
the command line, in shell history, or in agent transcripts.

No key yet? Ask for one. This prints a link, and an admin opens it and presses Approve:
  python3 scripts/cozy-tester.py --ask "Sprout QA" --share sprout
  python3 scripts/cozy-tester.py --account "Sprout QA" --target sprout

Usage:
  python3 scripts/cozy-tester.py --target sprout
  python3 scripts/cozy-tester.py --target commons --next /fridge
  python3 scripts/cozy-tester.py --mode token --out /tmp/tester-token.txt
"""
from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import stat
import sys
import time
import urllib.error
from urllib.parse import urlsplit
import urllib.request

DEFAULT_API_URL = 'https://api.cozycommons.dev'
DEFAULT_KEY_FILE = Path.home() / '.config' / 'cozy-commons' / 'tester.key'
ACCOUNTS_DIR = Path.home() / '.config' / 'cozy-commons' / 'testers'
ASK_POLL_SECONDS = 3
ASK_MAX_WAIT_SECONDS = 3600


class Refused(SystemExit):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _read_key(path: Path) -> str:
    if not path.is_file():
        raise SystemExit(
            f'Tester key file not found at {path}.\n'
            'Run this script with --ask "NAME" --share GAME_OR_APP and send an admin the link it prints.'
        )
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        print(f'Warning: {path} is readable by group/others (mode {oct(mode)}); run: chmod 600 "{path}"', file=sys.stderr)
    raw = path.read_text(encoding='utf-8').strip()
    if not raw.startswith('cct_'):
        raise SystemExit(f'File {path} does not contain a valid cct_ test account key.')
    return raw


def _validate_api_url(raw: str) -> str:
    cleaned = raw.strip().rstrip('/')
    parsed = urlsplit(cleaned)
    loopback = parsed.hostname in {'localhost', '127.0.0.1', '::1'}
    if parsed.scheme != 'https' and not (parsed.scheme == 'http' and loopback):
        raise SystemExit('COZY_API_URL / --api-url must use https:// (http:// is allowed only for loopback).')
    if not parsed.netloc or parsed.username or parsed.password:
        raise SystemExit('Invalid --api-url.')
    return cleaned


def _account_key_file(name: str) -> Path:
    slug = re.sub(r'[^a-z0-9]+', '-', name.lower()).strip('-')
    if not slug:
        raise SystemExit('An account name needs at least one letter or digit.')
    return ACCOUNTS_DIR / f'{slug}.key'


def _write_private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(path, flags, 0o600)
    if hasattr(os, 'fchmod'):
        os.fchmod(fd, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        handle.write(text + '\n')


def _post(url: str, payload: dict, key: str | None = None) -> dict:
    headers = {'Content-Type': 'application/json', 'Accept': 'application/json'}
    if key:
        headers['Authorization'] = f'Bearer {key}'
    req = urllib.request.Request(url, data=json.dumps(payload).encode('utf-8'), method='POST', headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode('utf-8'))
    except urllib.error.HTTPError as err:
        try:
            detail = json.loads(err.read().decode('utf-8')).get('detail') or ''
        except Exception:
            detail = ''
        problem = f'HTTP {err.code}{": " + str(detail) if detail else ""}'
        if err.code >= 500:
            raise urllib.error.URLError(problem) from None
        raise Refused(err.code, f'Request failed ({problem})') from None


def _claim(base: str, opened: dict) -> dict | None:
    """The answer so far, or None when the server could not give one just now."""
    try:
        return _post(f"{base}/{opened['ask_id']}/claim", {'claim_secret': opened['claim_secret']})
    except Refused as err:
        if err.status == 404:
            return {'state': 'expired'}
        if err.status == 429:
            return None
        raise
    except (OSError, http.client.HTTPException):
        return None


def ask(*, api_url: str, names: list[str], share: list[str], device: str) -> None:
    """Get keys for accounts that this computer has none for, after an admin's one approval."""
    files = {name: _account_key_file(name) for name in dict.fromkeys(names)}
    if len(set(files.values())) < len(files):
        raise SystemExit('Two of these names are too alike.')
    absent = [name for name, path in files.items() if not path.is_file()]
    for name in files:
        if name not in absent:
            print(f'This computer already has a key for {name}.{" Nothing more is shared with it." if share else ""}', file=sys.stderr)
    if not absent:
        return
    base = _validate_api_url(api_url) + '/account/test-accounts/asks'
    wanted = json.dumps([base, absent, share])
    # Kept until the keys are here, so the same command goes on with the same link after it was stopped.
    kept = ACCOUNTS_DIR / f'ask-{hashlib.sha256(wanted.encode()).hexdigest()[:16]}.json'
    opened = json.loads(kept.read_text(encoding='utf-8')) if kept.is_file() else None
    answer = _claim(base, opened) if opened else None
    if opened is None or (answer and answer['state'] == 'expired'):
        try:
            opened = _post(base, {'device': device, 'accounts': absent, 'share': share})
        except (OSError, http.client.HTTPException) as err:
            raise SystemExit(f'Could not reach {base}: {err}') from None
        _write_private(kept, json.dumps(opened))
        answer = None
    if answer is None or answer['state'] == 'pending':
        print(f"Ask an admin to open this link and press Approve (code {opened['code']}): {opened['approve_url']}", flush=True)
    end = time.monotonic() + ASK_MAX_WAIT_SECONDS
    while answer is None or answer['state'] == 'pending':
        if time.monotonic() > end:
            raise SystemExit('No answer yet. Run the same command again to go on waiting.')
        time.sleep(ASK_POLL_SECONDS)
        answer = _claim(base, opened)
    if answer['state'] == 'approved':
        for name, account in zip(absent, answer['accounts']):
            _write_private(files[name], account['agent_key'])
            print(f'Saved the key of {name}: {files[name]}', file=sys.stderr)
    kept.unlink()
    if answer['state'] == 'refused':
        raise SystemExit('The admin refused.')
    if answer['state'] == 'expired':
        raise SystemExit('Nobody answered in time. Run this again for a new link.')


def exchange(
    *,
    api_url: str,
    key: str,
    target: str,
    mode: str,
    next_path: str | None = None,
) -> dict:
    payload: dict[str, str] = {'target': target, 'mode': mode}
    if next_path:
        payload['next'] = next_path
    url = _validate_api_url(api_url) + '/account/test-accounts/exchange'
    try:
        return _post(url, payload, key)
    except (OSError, http.client.HTTPException) as err:
        raise SystemExit(f'Could not reach {url}: {err}') from None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Mint a short-lived Cozy Commons test-account sign-in link or bearer token.')
    parser.add_argument('--target', default='sprout', help='Destination: sprout, commons, workout, chefs, or any Cozy App slug.')
    parser.add_argument('--mode', choices=('link', 'token'), default='link', help='Return a 5-min single-use browser sign-in link or an API bearer token.')
    parser.add_argument('--next', dest='next_path', default=None, help='Optional relative path when --target commons (e.g. /fridge).')
    parser.add_argument('--key-file', default=os.environ.get('COZY_TESTER_KEY_FILE', str(DEFAULT_KEY_FILE)),
                        help='Path to file holding the cct_ key (default ~/.config/cozy-commons/tester.key).')
    parser.add_argument('--account', metavar='NAME', help='Use the key that --ask saved for this test account.')
    parser.add_argument('--ask', action='append', metavar='NAME', help='Ask an admin for a test account with this name. Repeat for more.')
    parser.add_argument('--share', action='append', default=[], metavar='GAME_OR_APP',
                        help='With --ask: read-only access to this game or app in the admin\'s Fridge, e.g. openbf or sprout.')
    parser.add_argument('--device', default=re.sub(r'[^A-Za-z0-9_. -]', '-', platform.node()).strip('-_. ')[:64] or 'agent',
                        help='With --ask: the name the admin sees (default: this computer).')
    parser.add_argument('--api-url', default=os.environ.get('COZY_API_URL', DEFAULT_API_URL),
                        help=f'Commons API origin (default {DEFAULT_API_URL}).')
    parser.add_argument('--out', default=None, help='Write the resulting link or token to this file (mode 0600) instead of stdout.')
    parser.add_argument('--json', dest='as_json', action='store_true', help='Print full JSON response.')
    args = parser.parse_args(argv)

    if args.ask:
        ask(api_url=args.api_url, names=args.ask, share=args.share, device=args.device)
        return 0
    key_file = _account_key_file(args.account) if args.account else Path(args.key_file).expanduser()
    try:
        result = exchange(
            api_url=args.api_url,
            key=_read_key(key_file),
            target=args.target,
            mode=args.mode,
            next_path=args.next_path,
        )
    except Refused as err:
        if err.status == 401:
            raise SystemExit(f'The key in {key_file} no longer works. Remove that file and use --ask for a new one.') from None
        raise

    if args.as_json:
        output = json.dumps(result)
    elif args.mode == 'link':
        output = result['sign_in_url']
    else:
        output = result['access_token']

    if args.out:
        out_path = Path(args.out).expanduser()
        _write_private(out_path, output)
        print(f'Wrote {args.mode} for {result.get("label") or "test account"} to {out_path}', file=sys.stderr)
    else:
        print(output)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
