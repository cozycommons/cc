import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {findChrome} from '../src/chrome.mjs';
import {TRACE, cozyJson, folder, program, serve} from './helpers.mjs';

const chrome = findChrome();
const SECRET = 'single-use-9f8e7d6c5b4a39281706';
const needsChrome = {skip: chrome ? false : 'Chrome is not on this computer'};

// Stands in for cozy-tester.py. It writes down its arguments and how the file it was told to write looks.
const tester = (t, link, log) => program(t, 'tester.py', `import json, os, sys
out = sys.argv[sys.argv.index('--out') + 1]
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
os.write(fd, ${JSON.stringify(link)}.encode() + b'\\n')
json.dump({'args': sys.argv[1:], 'folder': oct(os.stat(os.path.dirname(out)).st_mode & 0o777)}, open(${JSON.stringify(log)}, 'w'))
print('Wrote link for test account to ' + out, file=sys.stderr)
`);

const PAGE = `<!doctype html><title>Kids</title><body><script>
  const send = (report) => fetch('/arcade/telemetry/load', {method: 'POST', keepalive: true, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(report)}).catch(() => {});
  const mode = localStorage.getItem('mode');
  const remembered = localStorage.getItem('arcade.kids.catalog.v1');
  const GAMES = [{id: 'bath-time', title: 'Bath Time'}, {id: 'snack-time', title: 'Snack Time'}];
  setTimeout(() => {
    for (const {id, title} of GAMES) {
      const button = document.createElement('button');
      button.setAttribute('aria-label', 'Play ' + title);
      button.onclick = async () => {
        const base = {game: id, trace: '${TRACE}', request_id: 'cz-${TRACE}-1'};
        if (mode === 'error') console.error('lost ' + location.origin + '/x?code=${SECRET}');
        if (mode === 'throw') setTimeout(() => { throw new Error('game broke'); });
        if (mode === 'stuck') { await send({...base, outcome: 'stuck', photo_code: 'CZ-CJF7-A8W5'}); return; }
        await send({...base, outcome: 'ready', ready_ms: 5});
        await send({...base, outcome: 'painted', first_frame_ms: 9});
      };
      document.body.append(button);
    }
    localStorage.setItem('arcade.kids.catalog.v1', JSON.stringify(GAMES));
    send({game: '_shelf', outcome: 'ready', cache: remembered ? 'hit' : 'miss'});
  }, 30);
</script>`;

async function site(t, mode = '') {
  const used = [];
  const counted = [];
  const {url} = await serve(t, ({url: {pathname, searchParams}}) => {
    if (pathname === '/enter') {
      used.push(searchParams.get('code'));
      return {type: 'text/html', body: `<script>localStorage.setItem('sb-x-auth-token', '{}'); localStorage.setItem('mode', '${mode}'); location.replace('/arcade/kids');</script>`};
    }
    if (pathname === '/arcade/kids') return {type: 'text/html', body: PAGE};
    if (pathname === '/favicon.ico') return {status: 204, body: ''};
    if (pathname === '/arcade/telemetry/load') {
      counted.push(pathname);
      return {status: 204, body: ''};
    }
    return null;
  });
  return {url, used, counted, link: `${url}/enter?code=${SECRET}`};
}

async function live(t, mode, ...args) {
  const {url, used, counted, link} = await site(t, mode);
  const log = join(await folder(t), 'log.json');
  const saved = join(await folder(t), 'out.json');
  const result = await cozyJson(['slo', '--live', url, '--out', saved, ...args], {env: {CHROME_PATH: chrome}, paths: {tester: await tester(t, link, log)}});
  const asked = JSON.parse(await readFile(log, 'utf8'));
  const everything = JSON.stringify(result) + (existsSync(saved) ? await readFile(saved, 'utf8') : '');
  assert.ok(!everything.includes(SECRET), 'the sign-in link got out');
  assert.ok(!existsSync(asked.args.at(-1)), 'the sign-in link was left on disk');
  return {result, asked, used, counted};
}

test('a live run signs in once, loads the shelf and a game, and passes', needsChrome, async (t) => {
  const {result, asked, used, counted} = await live(t, '', '--game', 'snack-time');
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(used, [SECRET]);
  assert.deepEqual(asked.args.slice(0, -1), ['--target', 'commons', '--next', '/arcade/kids', '--out']);
  assert.equal(asked.folder, '0o700');
  assert.deepEqual([result.game.game, result.game.outcome, result.game.trace], ['snack-time', 'painted', TRACE]);
  assert.equal(result.shelf.cache, 'miss');
  assert.deepEqual(counted, [], 'the run counted as a player');
  assert.ok(result.shelf_ms > 0 && result.game_ms >= 0);
  assert.deepEqual(result.checks.map(({ok}) => ok), Array(6).fill(true));
});

test('a warm run keeps the remembered shelf', needsChrome, async (t) => {
  assert.equal((await live(t, '', '--cache', 'warm')).result.shelf.cache, 'hit');
});

test('console errors, page errors and stuck games each fail the run', needsChrome, async (t) => {
  const failing = ({result}) => [result.verdict, ...result.checks.filter(({ok}) => !ok).map(({name}) => name)];
  const [error, thrown, stuck] = await Promise.all([live(t, 'error'), live(t, 'throw'), live(t, 'stuck')]);
  assert.deepEqual(failing(error), ['FAIL', 'no-console-errors']);
  assert.match(error.result.checks.at(-1).detail[0], /^lost http/);
  assert.deepEqual(failing(thrown), ['FAIL', 'no-page-errors']);
  assert.deepEqual(failing(stuck), ['FAIL', 'game-loaded', 'game-in-time']);
  assert.equal(stuck.result.game.photo_code, 'CZ-CJF7-A8W5');
});

test('a game that is not on the shelf is INVALID and lists what is', needsChrome, async (t) => {
  const {result} = await live(t, '', '--game', 'nope');
  assert.deepEqual([result.verdict, result.games], ['INVALID', ['bath-time', 'snack-time']]);
});

test('a refused key is AUTH_ERROR, and a link to another site is not followed', async (t) => {
  const paths = async (source) => ({env: {CHROME_PATH: process.execPath}, paths: {tester: await program(t, 'tester.py', source)}});
  const refused = await cozyJson(['slo', '--live'], await paths(`import sys\nsys.exit('Could not sign in (HTTP 401: key cct_${SECRET} refused at https://x.test/?code=${SECRET})')\n`));
  assert.equal(refused.verdict, 'AUTH_ERROR');
  assert.ok(!JSON.stringify(refused).includes(SECRET));
  assert.equal((await cozyJson(['slo', '--live'], await paths("import sys\nsys.exit('This computer is not connected yet (no key at x).')\n"))).verdict, 'AUTH_ERROR');
  assert.equal((await cozyJson(['slo', '--live'], await paths("import sys\nsys.exit('Could not reach https://api.test: timed out')\n"))).verdict, 'INCONCLUSIVE');
  assert.equal((await cozyJson(['slo', '--live'], await paths(''))).verdict, 'INCONCLUSIVE');
  const log = join(await folder(t), 'log.json');
  const other = await cozyJson(['slo', '--live', 'https://a.test'], {env: {CHROME_PATH: process.execPath}, paths: {tester: await tester(t, `https://b.test/enter?code=${SECRET}`, log)}});
  assert.equal(other.verdict, 'INVALID');
  assert.match(other.error, /b\.test, not at a\.test/);
  assert.ok(!JSON.stringify(other).includes(SECRET));
});
