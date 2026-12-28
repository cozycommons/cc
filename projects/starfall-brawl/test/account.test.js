import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccount, matchReport } from '../src/account.js';
import { createMatch } from '../src/sim.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(respond) {
  const on = {}, calls = [];
  const el = { hidden: false, innerHTML: '', addEventListener: (type, fn) => { on[type] = fn; } };
  let reloads = 0;
  const account = createAccount(el, {
    fetch: async (url, init = {}) => { calls.push([init.method || 'GET', url, init.body && JSON.parse(init.body)]); return respond(url); },
    reload: () => { reloads++; },
  });
  return { account, el, on, calls, reloads: () => reloads };
}

const health = user_id => Response.json({ status: 'ok', user_id, role: user_id ? 'member' : 'public' });
function finished(winner = 1) {
  const m = createMatch({ chars: [0, 3], stage: 2, cpu: [0, 6] });
  m.over = { winner, frame: 1830 };
  return m;
}

test('the report names fighters, stage, CPU level and winner, and a draw has no winner', () => {
  assert.deepEqual(matchReport(finished()), { fighters: ['astra', 'nix'], winner: 1, cpu: 6, stage: 'forge', seconds: 31 });
  assert.equal(matchReport(finished(-1)).winner, null);
  const long = finished(); long.over.frame = 60 * 60 * 90;
  assert.equal(matchReport(long).seconds, 3600);
});

test('anonymous players get a sign-in link in menus only, and nothing is sent', async () => {
  const { account, el, calls } = setup(() => health(null));
  assert.equal(el.hidden, true);
  await account.load();
  assert.equal(el.hidden, false);
  assert.match(el.innerHTML, /href="\/_commons\/login"/);
  account.showInMenu(false);
  assert.equal(el.hidden, true);
  await account.report(finished());
  assert.deepEqual(calls, [['GET', '/api/starfall/health', undefined]]);
});

test('signed-in players send one report per finished match', async () => {
  const { account, el, calls } = setup(url => (url.endsWith('health') ? health('u') : Response.json({ recorded: true }, { status: 201 })));
  await account.load();
  assert.match(el.innerHTML, /SIGN OUT/);
  await account.report(finished());
  assert.deepEqual(calls.slice(1), [['POST', '/api/starfall/matches', matchReport(finished())]]);
});

test('a missing API, a network failure and a page instead of JSON all leave the control hidden', async () => {
  for (const respond of [() => new Response('', { status: 503 }), () => { throw new TypeError('offline'); }, () => new Response('<!doctype html>')]) {
    const { account, el } = setup(respond);
    await account.load();
    assert.equal(el.hidden, true);
  }
});

test('a failed report is silent, and an ended session brings back the sign-in link', async () => {
  let reply = () => { throw new TypeError('offline'); };
  const { account, el } = setup(url => (url.endsWith('health') ? health('u') : reply()));
  await account.load();
  await account.report(finished());
  assert.match(el.innerHTML, /SIGN OUT/);
  reply = () => new Response('', { status: 401 });
  await account.report(finished());
  assert.match(el.innerHTML, /SIGN IN/);
});

test('sign out reloads only after it worked', async () => {
  let status = 500;
  const { account, el, on, calls, reloads } = setup(url => (url.endsWith('health') ? health('u') : new Response(null, { status })));
  await account.load();
  const click = { target: { closest: () => ({}) } };
  on.click(click); await settle();
  assert.equal(reloads(), 0);
  assert.match(el.innerHTML, /COULD NOT SIGN OUT/);
  status = 204;
  on.click(click); await settle();
  assert.equal(reloads(), 1);
  assert.deepEqual(calls.at(-1), ['POST', '/_commons/logout', undefined]);
});

test('Enter and Space on the control stay away from the game, other keys pass', () => {
  const { on } = setup(() => health(null));
  const stopped = code => { let hit = false; on.keydown({ code, stopPropagation: () => { hit = true; } }); return hit; };
  assert.deepEqual(['Enter', 'Space', 'KeyF'].map(stopped), [true, true, false]);
});
