import assert from 'node:assert/strict';
import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {INTERVAL, decide, findPlaywright, judgeFailureScreen, printLaunchd, scrub} from './arcade-browser-canary.mjs';

test('decide requires two consecutive failures, repeats hourly, and announces recovery', () => {
  const state = {};
  const base = 1_800_000_000;
  const bad = {
    connectivity: {status: 'ok'},
    guest_shelf: {status: 'ok'},
    kids_shelf: {status: 'ok'},
    kids_game: {status: 'ok'},
    pokemon: {status: 'failed', game: 'Play Pokémon', error: 'failure screen (CSP(2))'},
  };
  const good = {
    connectivity: {status: 'ok'},
    guest_shelf: {status: 'ok'},
    kids_shelf: {status: 'ok'},
    kids_game: {status: 'ok'},
    pokemon: {status: 'ok'},
  };

  // First failure: queued as pending, no alert yet.
  assert.deepEqual(decide(state, bad, base), ['failed', null]);
  assert.deepEqual(state.pending, ['pokemon']);

  // Second consecutive failure within 2*INTERVAL: alerts!
  const [s2, m2] = decide(state, bad, base + INTERVAL);
  assert.equal(s2, 'failed');
  assert.match(m2, /Arcade browser canary: pokemon Play Pokémon failure screen \(CSP\(2\)\)/);
  state.active = ['pokemon'];
  state.sent = base + INTERVAL;

  // Next slot (30 min later): suppressed by 1h reminder interval.
  assert.deepEqual(decide(state, bad, base + 2 * INTERVAL), ['failed', null]);

  // 1h later: reminder fires.
  const [, m4] = decide(state, bad, base + 3 * INTERVAL);
  assert.match(m4, /Arcade browser canary: pokemon/);
  state.sent = base + 3 * INTERVAL;

  // Recovery clears active incident and alerts.
  const [s5, m5] = decide(state, good, base + 4 * INTERVAL);
  assert.equal(s5, 'ok');
  assert.match(m5, /recovered/);
});

test('decide returns unknown and clears pending when offline', () => {
  const state = {pending: ['pokemon']};
  const [status, msg] = decide(state, {connectivity: {status: 'failed'}, pokemon: {status: 'failed'}}, 1_800_000_000);
  assert.equal(status, 'unknown');
  assert.equal(msg, null);
  assert.equal(state.pending, undefined);
});

test('scrub removes tickets, keys, and tokens', () => {
  const clean = scrub('GET https://api.cozycommons.dev/arcade/w/wl.secret.sig/?token=abc Bearer eyJ123 cct_abc123');
  assert.doesNotMatch(clean, /wl\.secret|abc123|eyJ123|=abc/);
  assert.match(clean, /\/arcade\/w\/<ticket>/);
  assert.match(clean, /Bearer <redacted>/);
  assert.match(clean, /cct_<redacted>/);
});

test('printLaunchd outputs valid 30-minute launchd plist', () => {
  const xml = printLaunchd('/path/to/arcade-browser-canary.mjs', '/opt/homebrew/bin/node');
  assert.match(xml, /<string>dev\.cozycommons\.arcade-browser-canary<\/string>/);
  assert.match(xml, /<integer>1800<\/integer>/);
  assert.match(xml, /<string>\/opt\/homebrew\/bin\/node<\/string>/);
  assert.match(xml, /<string>\/path\/to\/arcade-browser-canary\.mjs<\/string>/);
});

test('scrub removes a ticket that stands alone', () => {
  assert.equal(scrub('refused wl.secret.sig today'), 'refused <ticket> today');
});

test('a failure screen needs a button to tap, a photo code and a QR code that says the same', () => {
  const good = {again: true, label: 'Copy game report CZ-CJF7-A8W5', width: 66, height: 66, viewBox: '0 0 33 33', d: 'M'.repeat(600)};
  const read = () => 'CZ-CJF7-A8W5 10:30Z abc1234';
  assert.equal(judgeFailureScreen(good), null);
  assert.equal(judgeFailureScreen(good, read), null);
  for (const [change, wrong] of [[{again: false}, /Try again/], [{label: 'Copy game report'}, /photo code/], [{width: 40}, /large enough/], [{d: 'M0 0'}, /large enough/]]) {
    assert.match(judgeFailureScreen({...good, ...change}, read), wrong);
  }
  assert.match(judgeFailureScreen(null), /no failure screen/);
  assert.match(judgeFailureScreen(good, () => 'CZ-XXXX-XXXX 10:30Z'), /something else/);
  assert.match(judgeFailureScreen(good, () => { throw new Error('x'); }), /cannot be read/);
});

test('an engine nobody knows is refused, and Playwright that is not there is no crash', async () => {
  assert.equal(findPlaywright(['/nowhere']), null);
  const script = new URL('./arcade-browser-canary.mjs', import.meta.url).pathname;
  const {code, stdout} = await promisify(execFile)(process.execPath, [script, '--dry-run', '--engine', 'gecko']).catch((error) => error);
  assert.equal(code, 1);
  assert.match(JSON.parse(stdout).error, /chromium, webkit or both/);
});
