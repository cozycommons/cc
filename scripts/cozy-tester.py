#!/usr/bin/env python3
"""Exchange a local Cozy Commons test-account key for a short-lived sign-in link or token.

Reads the revocable tester key (cct_...) from a private local file (default
~/.config/cozy-commons/tester.key, chmod 600) so the secret never appears on
the command line, in shell history, or in agent transcripts.

Usage:
  python3 scripts/cozy-tester.py --target sprout
  python3 scripts/cozy-tester.py --target commons --next /fridge
  python3 scripts/cozy-tester.py --mode token --out /tmp/tester-token.txt
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import stat
import sys
import urllib.error
from urllib.parse import urlsplit
import urllib.request

DEFAULT_API_URL = 'https://api.cozycommons.dev'
DEFAULT_KEY_FILE = Path.home() / '.config' / 'cozy-commons' / 'tester.key'


def _read_key(path: Path) -> str:
    if not path.is_file():
        raise SystemExit(
            f'Tester key file not found at {path}.\n'
            'Create a test account at https://cozycommons.dev/admin?section=testers, '
            'copy its cct_ key once, and save it with chmod 600.'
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
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode('utf-8'),
        method='POST',
        headers={
            'Authorization': f'Bearer {key}',
            'Content-Type': 'application/json',
            'Accept': 'application/json',
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode('utf-8'))
    except urllib.error.HTTPError as err:
        detail = ''
        try:
            body = json.loads(err.read().decode('utf-8'))
            detail = body.get('detail') or ''
        except Exception:
            detail = ''
        raise SystemExit(f'Exchange failed (HTTP {err.code}){": " + detail if detail else ""}') from None
    except urllib.error.URLError as err:
        raise SystemExit(f'Could not reach {url}: {err.reason}') from None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Mint a short-lived Cozy Commons test-account sign-in link or bearer token.')
    parser.add_argument('--target', default='sprout', help='Destination: sprout, commons, workout, chefs, or any Cozy App slug.')
    parser.add_argument('--mode', choices=('link', 'token'), default='link', help='Return a 5-min single-use browser sign-in link or an API bearer token.')
    parser.add_argument('--next', dest='next_path', default=None, help='Optional relative path when --target commons (e.g. /fridge).')
    parser.add_argument('--key-file', default=os.environ.get('COZY_TESTER_KEY_FILE', str(DEFAULT_KEY_FILE)),
                        help='Path to file holding the cct_ key (default ~/.config/cozy-commons/tester.key).')
    parser.add_argument('--api-url', default=os.environ.get('COZY_API_URL', DEFAULT_API_URL),
                        help=f'Commons API origin (default {DEFAULT_API_URL}).')
    parser.add_argument('--out', default=None, help='Write the resulting link or token to this file (mode 0600) instead of stdout.')
    parser.add_argument('--json', dest='as_json', action='store_true', help='Print full JSON response.')
    args = parser.parse_args(argv)

    key = _read_key(Path(args.key_file).expanduser())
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
