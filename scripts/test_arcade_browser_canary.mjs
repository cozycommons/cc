import assert from 'node:assert/strict';
import test from 'node:test';
import {INTERVAL, decide, printLaunchd, scrub} from './arcade-browser-canary.mjs';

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
