#!/usr/bin/env python3
"""One Arcade watchdog sample. Only fixed check names and errors reach output."""
import argparse
from datetime import datetime
from html.parser import HTMLParser
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import re
import signal
import stat
import sys
import time
from urllib.parse import urljoin, urlsplit
import urllib.request

SCRIPT = Path(__file__).resolve()
spec = importlib.util.spec_from_file_location('cozy_tester', SCRIPT.with_name('cozy-tester.py'))
tester = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tester)

API = tester.DEFAULT_API_URL
SITE = 'https://cozycommons.dev'
PLAYER = 'https://play.cozycommons.dev'
INGEST = 'https://perf-ingest.cozycommons.dev'
ONLINE = 'https://www.gstatic.com/generate_204'
NTFY = 'https://ntfy.sh/'
COMPARE = 'https://api.github.com/repos/cozycommons/cc/compare/'
CONFIG = tester.DEFAULT_KEY_FILE.parent
STATE = Path.home() / '.local/state/cozy-commons/arcade-watch.json'
INTERVAL = 300
# The pager gathers failures of people signed out for half an hour before it tells of more.
OVERDUE = 45 * 60
# Longer than Coolify takes to build and swap either container.
ROLLOUT = 30 * 60
# What Coolify redeploys each container for. Keep it the same as docs/deployment.md.
WATCHED = {
    'backend': (
        'projects/commons/backend/', '.dockerignore', 'projects/commons/web/mcp-view.html', 'projects/commons/web/vite.mcp-app.config.js',
        'projects/commons/web/package.json', 'projects/commons/web/package-lock.json', 'projects/commons/web/postcss.config.js',
        'projects/commons/web/src/mcp-app/', 'projects/commons/web/src/json-render/', 'projects/commons/web/src/components/ui/',
        'projects/commons/web/src/lib/', 'projects/commons/web/src/design/commons-theme.css',
        'projects/commons/web/src/design/shadcn-theme.css', 'packages/design-system/commons/',
    ),
    'frontend': (
        'projects/commons/web/', 'packages/design-system/', 'packages/canvas/', 'packages/apartment-3d/', 'packages/cozy-perf/',
    ),
}
# GitHub lists no more files than this in one comparison.
MOST_FILES = 300


class Failure(Exception):
    """Safe to display."""


def origin(url):
    parts = urlsplit(url)
    return f'{parts.scheme}://{parts.netloc}'


class SameOrigin(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if req.get_method() != 'GET' or origin(newurl) != origin(req.full_url):
            raise Failure('unexpected redirect')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


HTTP = urllib.request.build_opener(SameOrigin)
HTTP.addheaders = [('User-Agent', 'cozy-arcade-watch/1')]
TYPES = {
    'json': ('application/json',),
    'document': ('text/html',),
    'game_document': ('text/html',),
    'script': ('application/javascript', 'text/javascript', 'application/x-javascript'),
    'style': ('text/css',),
}


def fetch(url, kind='json', key=None, data=None):
    headers = {'Authorization': f'Bearer {key}'} if key else {}
    if data is not None:
        headers['Content-Type'] = 'application/json'
        data = json.dumps(data).encode()
    with HTTP.open(urllib.request.Request(url, data, headers), timeout=10) as response:
        if kind == 'online':
            return response.status == 204
        mime = response.headers.get_content_type()
        valid = mime.startswith('image/') if kind == 'cover' else mime in TYPES['script' if kind == 'entry' else kind]
        if not valid:
            raise Failure('wrong content type')
        limit = 4 * 1024 * 1024 if kind in ('json', 'document', 'game_document', 'entry') else 1024
        body = response.read(limit)
        if not body.strip():
            raise Failure('empty body')
        if kind == 'json':
            return json.loads(body)
        if kind == 'entry':
            return body.decode()
        if kind == 'document':
            return response.url, body.decode()
        if kind == 'game_document':
            return response.url, body.decode(), response.headers.get('Content-Security-Policy', '')


class Assets(HTMLParser):
    def __init__(self, url):
        super().__init__()
        self.url = url
        self.files = {}
        self.scripts = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'script':
            kind, path = 'script', attrs.get('src')
        elif tag == 'link' and 'modulepreload' in (attrs.get('rel') or '').lower().split() and attrs.get('as', 'script') == 'script':
            kind, path = 'script', attrs.get('href')
        elif tag == 'link' and 'stylesheet' in (attrs.get('rel') or '').lower().split():
            kind, path = 'style', attrs.get('href')
        else:
            return
        if path:
            url = urljoin(self.url, path)
            if origin(url) == origin(self.url):
                self.files[url] = kind
                if tag == 'script':
                    self.scripts.append(url)


def check_shelf(report):
    report['stage'] = 'document'
    base, html = fetch(SITE + '/arcade/kids', kind='document')
    assets = Assets(base)
    assets.feed(html)
    assets.close()
    report['stage'] = 'entry'
    entry = next((url for url in assets.scripts
                  if re.fullmatch(r'/assets/index-[a-zA-Z0-9_-]+\.js', urlsplit(url).path)), None)
    if not entry:
        raise Failure('missing shelf entry')
    source = fetch(entry, kind='entry')
    for url, kind in assets.files.items():
        if url != entry:
            report['stage'] = kind
            fetch(url, kind=kind)
    report['stage'] = 'kids bundle'
    chunk = re.search(r'\bKidsArcade-[a-zA-Z0-9_-]+\.js\b', source)
    if not chunk:
        raise Failure('missing Kids bundle reference')
    fetch(SITE + '/assets/' + chunk.group(), kind='script')
    dependencies = re.findall(r'\b(?:KidsArcade-[a-zA-Z0-9_-]+\.css|LazySupabaseProvider-[a-zA-Z0-9_-]+\.js)\b', source)
    for name in sorted(set(dependencies)):
        report['stage'] = 'kids style' if name.endswith('.css') else 'sign-in module'
        fetch(SITE + '/assets/' + name, kind='style' if name.endswith('.css') else 'script')
    del report['stage']


def missed_deploy(old, new, service, now):
    """Whether `service`, still on `old`, should have been deployed for a commit up to `new`. None if GitHub cannot say."""
    try:
        found = fetch(f'{COMPARE}{old}...{new}')
        if found['status'] == 'behind':
            return False
        if found['status'] == 'diverged':
            return True
        # `main` moves by merges. What came in just now may still be building, so only what came before that counts.
        merges = [commit for commit in found['commits'] if len(commit['parents']) > 1] or found['commits']
        due = [commit['sha'] for commit in merges
               if now - datetime.fromisoformat(commit['commit']['committer']['date'].replace('Z', '+00:00')).timestamp() >= ROLLOUT]
        if not due:
            return False
        if due[-1] != merges[-1]['sha']:
            found = fetch(f'{COMPARE}{old}...{due[-1]}')
        names = [name for file in found['files'] for name in (file['filename'], file.get('previous_filename')) if name]
        return len(found['files']) >= MOST_FILES or any(name.startswith(WATCHED[service]) for name in names)
    except (Failure, OSError, KeyError, IndexError, TypeError, ValueError):
        return None


def check_drift(report, now):
    """The page and the API are deployed apart, so one can stay behind without either being down."""
    report['stage'] = 'backend build'
    health = fetch(API + '/health')
    backend, uptime = health.get('git_sha'), health.get('uptime_seconds')
    if not re.fullmatch(r'[0-9a-f]{40}', str(backend)) or type(uptime) not in (int, float):
        raise Failure('missing')
    report['stage'] = 'frontend build'
    page = fetch(SITE + '/', kind='document')[1]
    meta = re.search(r'<meta name="cozy-build" content="([0-9a-f]{40})"', page)
    if not meta:
        raise Failure('missing')
    frontend = meta.group(1)
    del report['stage']
    report.update(backend=backend[:7], frontend=frontend[:7])
    # A new process may be the deploy that ends the difference.
    if backend == frontend or uptime <= ROLLOUT:
        return
    # Most merges change only one of the two, which leaves the other rightly on an older commit.
    answers = {'backend': missed_deploy(backend, frontend, 'backend', now), 'frontend': missed_deploy(frontend, backend, 'frontend', now)}
    behind = [service for service, missed in answers.items() if missed]
    if behind:
        raise Failure(f"{' and '.join(behind)} missed a deploy ({backend[:7]} and {frontend[:7]})")
    if None in answers.values():
        report['compared'] = False


def delivery_failure(page, reason):
    # Relay only a bounded count and a lookup code. Never forward free text from the browser.
    pending = page['count'] - page['told']
    if pending <= 0:
        return Failure(reason)
    summary = f"{reason}, {min(pending, 99999)} unreported"
    launches = page.get('launches') or []
    code = launches[-1].get('code') if launches else None
    if isinstance(code, str) and re.fullmatch(r'CZ-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}', code):
        summary += f", latest {code}"
    return Failure(summary)


DELIVERY_REASON = r'(?:http_[1-5][0-9]{2}|timeout|network|invalid_receipt)'
DELIVERY_ERROR = re.compile(rf'(?:topic_missing|relay_unconfigured|{DELIVERY_REASON}|(?:{DELIVERY_REASON}_)?relay_{DELIVERY_REASON})')


def check_pager(now, report):
    key = (CONFIG / 'perf.key').read_text().strip()
    if not key:
        raise Failure('missing read key')
    result = fetch(INGEST + '/v1/pager', key=key)
    report.update(configured=result['configured'] is True, relay_configured=result.get('relay_configured') is True,
                  delivery_error=None)
    for page in result['pages']:
        if page['closed_at'] is not None:
            continue
        error = page.get('delivery_error')
        if error:
            report['delivery_error'] = error if isinstance(error, str) and DELIVERY_ERROR.fullmatch(error) else 'unknown'
        pending = page['count'] - page['told']
        if pending <= 0:
            # A failed quiet notification does not leave any loads to relay.
            continue
        if type(page.get('id')) is int and type(page['count']) is int:
            report['batch'] = [page['id'], page['count']]
        if not report['configured']:
            raise delivery_failure(page, 'not configured')
        if page.get('failed_sends', 0) > 0 or error:
            raise delivery_failure(page, 'delivery failed')
        launches = page.get('launches', [])
        since = page['opened_at']
        if launches:
            since = launches[max(0, len(launches) - pending)]['at']
        if now - datetime.fromisoformat(since.replace('Z', '+00:00')).timestamp() > OVERDUE:
            raise delivery_failure(page, 'delivery overdue')
    if not report['configured']:
        raise Failure('not configured')


def allows_frame(csp, parent_origin, doc_origin):
    if not csp:
        return True
    for directive in csp.split(';'):
        tokens = directive.strip().split()
        if tokens and tokens[0].lower() == 'frame-ancestors':
            sources = tokens[1:]
            if "'none'" in sources:
                return False
            return parent_origin in sources or (parent_origin == doc_origin and "'self'" in sources)
    return True


def check_game(report, slot):
    def measure(name, fn, **kwargs):
        report['stage'] = name
        start = time.monotonic()
        try:
            return fn(**kwargs)
        finally:
            times = report['ms']
            times[name] = times.get(name, 0) + round((time.monotonic() - start) * 1000)

    report['stage'] = 'sign-in'
    key = tester._read_key(CONFIG / 'tester.key')
    token = measure('sign-in', tester.exchange, api_url=API, key=key,
                    target='commons', mode='token')['access_token']
    package = measure('package', fetch, url=API + '/arcade/package', key=token)
    games = [g for g in package['games'] if g.get('kind') == 'web_bundle'
             and (g.get('group', '').strip().lower() == 'kids' or g.get('id') == 'pokemon-gen1')]
    if not games:
        raise Failure('no Kids games')
    game = games[slot % len(games)]
    launch = measure('session', fetch, url=API + '/arcade/sessions', key=token,
                     data={'game': game['id'], 'version': package['version']})
    url = launch['launch_url']
    if origin(url) not in (API, PLAYER):
        raise Failure('unexpected player origin')
    base, html, csp = measure('document', fetch, url=url, kind='game_document')
    report['stage'] = 'frame policy'
    if not allows_frame(csp, origin(SITE), origin(base)):
        raise Failure('frame-ancestors blocks Kids')
    assets = Assets(base)
    assets.feed(html)
    assets.close()
    if 'script' not in assets.files.values():
        raise Failure('no local scripts')
    for url, kind in assets.files.items():
        measure(kind, fetch, url=url, kind=kind)
    # The loading screen imports the meadow only when a child has to wait, so nothing in the page names it.
    loader = next((url for url in assets.scripts if urlsplit(url).path.endswith('/cozy-load.js')), None)
    if loader:
        measure('meadow', fetch, url=urljoin(loader, 'cozy-toy.mjs'), kind='script')
    report['stage'] = 'cover'
    cover = game.get('thumb_url') or package.get('covers', {}).get(game['id'])
    if not cover or origin(urljoin(API, cover)) not in (API, PLAYER):
        raise Failure('missing or invalid cover')
    measure('cover', fetch, url=urljoin(API, cover), kind='cover')
    del report['stage']


def sample(now, slot):
    checks = {}

    def run(name, probe, covered=True):
        report = checks[name] = {'status': 'not covered'}
        if not covered:
            return
        start = time.monotonic()
        report.update(status='failed', ms={})
        try:
            if probe(report) is False:
                raise Failure('unhealthy')
            report['status'] = 'ok'
        except Failure as exc:
            report['error'] = str(exc)
        except urllib.error.HTTPError as exc:
            report['error'] = f'HTTP {exc.code}'
        except (Exception, SystemExit):
            report['error'] = 'request or response error'
        report['ms']['total'] = round((time.monotonic() - start) * 1000)

    run('connectivity', lambda _: fetch(ONLINE, 'online'))
    if checks['connectivity']['status'] == 'ok':
        run('api', lambda _: fetch(API + '/ready')['status'] == 'ready')
        run('ingest', lambda _: fetch(INGEST + '/v1/health')['ok'] is True)
        run('pager', lambda report: check_pager(now, report), (CONFIG / 'perf.key').is_file())
        run('shelf', check_shelf)
        run('drift', lambda report: check_drift(report, now), checks['api']['status'] == 'ok')
        run('game', lambda report: check_game(report, slot), (CONFIG / 'tester.key').is_file())
        if any(r['status'] == 'failed' for r in checks.values()):
            run('connectivity', lambda _: fetch(ONLINE, 'online'))
    return checks


def decide(state, checks, now, slot):
    active = set(state.get('active', []))
    if checks['connectivity']['status'] != 'ok' or time.time() - now >= INTERVAL:
        state.pop('pending', None)
        return 'unknown', None
    failed = {k for k, r in checks.items() if r['status'] == 'failed'}
    missing = {k for k, r in checks.items() if r['status'] == 'not covered'}
    consecutive = 0 <= now - state.get('at', 0) < 2 * INTERVAL
    confirmed = failed.intersection(state.get('pending', [])) if consecutive else set()
    state.update(at=now, pending=sorted(failed), slot=slot if 'game' in failed else None)
    batch = checks.get('pager', {}).get('batch')
    new_batch = batch and 'pager' in failed and batch != state.get('relayed')
    if new_batch:
        confirmed.add('pager')
    if confirmed and (new_batch or not active or now - state['sent'] >= 3600):
        reasons = []
        for name in sorted(confirmed):
            r = checks[name]
            reasons.append(' '.join(filter(None, (name, r.get('stage'), r['error']))))
        return 'failed', 'Arcade watchdog: ' + ', '.join(reasons)
    if active and not failed and not active.intersection(missing):
        return 'ok', 'Arcade watchdog recovered: previously failing checks passed'
    if failed:
        return 'failed', None
    return ('unknown' if active & missing else 'ok'), None


def private_file(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW)) as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.getuid():
            raise Failure('expected private file')
        return handle.read().strip()


def notify(message):
    topic = private_file(CONFIG / 'arcade-watch.topic')
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', topic):
        raise Failure('invalid topic')
    response = fetch(NTFY, data={'topic': topic, 'message': message})
    if response.get('event') != 'message' or response.get('topic') != topic:
        raise Failure('publish rejected')


def watch(dry):
    now = int(time.time())
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    slot = state.get('slot')
    if slot is None or now - state.get('at', 0) >= 2 * INTERVAL:
        slot = now // INTERVAL
    checks = sample(now, slot)
    status, message = decide(state, checks, now, slot)
    result = dict(status=status, checks=checks, dry_run=dry, message=message)
    if not dry:
        if message:
            try:
                notify(message)
            except Exception:
                result['notification'] = 'failed'
            else:
                active = set(state.get('active', []))
                state['active'] = sorted(active.union(state['pending'])) if status == 'failed' else []
                if 'pager' in state['pending'] and checks['pager'].get('batch'):
                    state['relayed'] = checks['pager'].get('batch')
                state['sent'] = now
                result['notification'] = 'sent'
        STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temp = STATE.with_suffix('.tmp')
        temp.write_text(json.dumps(state))
        temp.replace(STATE)
    return result


class RunExpired(BaseException):
    """Interrupt even probes that catch ordinary request errors."""


def timed_out(signum, frame):
    raise RunExpired


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--print-launchd', action='store_true')
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args()
    if args.print_launchd:
        print(plistlib.dumps(dict(Label='dev.cozycommons.arcade-watch', StartInterval=INTERVAL,
                                  ProgramArguments=[sys.executable, str(SCRIPT), '--json'])).decode())
        return 0
    os.umask(0o077)
    signal.signal(signal.SIGALRM, timed_out)
    signal.alarm(180)
    try:
        result = watch(args.dry_run)
    except RunExpired:
        result = dict(status='unknown', error='run timed out')
    except Exception:
        result = dict(status='unknown', error='watchdog or state error')
    finally:
        signal.alarm(0)
    print(json.dumps(result, indent=None if args.json else 2))
    return int(result['status'] != 'ok' or result.get('notification') == 'failed')


if __name__ == '__main__':
    sys.exit(main())
