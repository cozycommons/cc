import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccount, matchReport } from '../src/account.js';
import { createMatch } from '../src/sim.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(respond) {
  const on = {}, calls = [], accounts = [];
  let html = '', writes = 0;
  const el = { hidden: false, get innerHTML() { return html; }, set innerHTML(value) { html = value; writes++; }, addEventListener: (type, fn) => { on[type] = fn; } };
  let reloads = 0;
  const account = createAccount(el, {
    fetch: async (url, init = {}) => { calls.push([init.method || 'GET', url, init.body && JSON.parse(init.body)]);
      if (init.method === 'POST') accounts.push(init.headers?.['X-Starfall-Account']);
      return respond(url); },
    reload: () => { reloads++; },
  });
  return { account, el, on, calls, accounts, writes: () => writes, reloads: () => reloads };
}

const health = user_id => Response.json({ status: 'ok', user_id, role: user_id ? 'member' : 'public' });
const saved = () => Response.json({ recorded: true }, { status: 201 });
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
  const { account, el, calls, accounts } = setup(url => (url.endsWith('health') ? health('u') : saved()));
  await account.load();
  assert.match(el.innerHTML, /SIGN OUT/);
  await account.report(finished());
  assert.deepEqual(calls.slice(1), [['POST', '/api/starfall/matches', matchReport(finished())]]);
  assert.deepEqual(accounts, ['u']);
});

test('after an account switch in another tab the match is dropped, and the next one is saved for the new account', async () => {
  let current = 'old';
  const page = setup(url => (url.endsWith('health') ? health(current)
    : page.accounts.at(-1) === current ? saved() : new Response('', { status: 409 })));
  const { account, el, accounts, calls } = page;
  await account.load();
  current = 'new';
  await account.report(finished());
  assert.deepEqual(accounts, ['old'], 'the refused match is not sent again');
  assert.equal(calls.at(-1)[1], '/api/starfall/health');
  assert.match(el.innerHTML, /LAST MATCH NOT SAVED/);
  await account.report(finished());
  assert.deepEqual(accounts, ['old', 'new']);
  assert.match(el.innerHTML, /SAVING MATCH RESULTS/);
});

test('a refused report with no answer about the new session hides the control', async () => {
  let up = true;
  const { account, el, accounts } = setup(url => {
    if (!up) throw new TypeError('offline');
    if (url.endsWith('health')) return health('u');
    up = false;
    return new Response('', { status: 409 });
  });
  await account.load();
  await account.report(finished());
  assert.equal(el.hidden, true);
  await account.report(finished());
  assert.deepEqual(accounts, ['u']);
});

test('a page that could not check the session at first tries again when a match ends', async () => {
  let up = false;
  const { account, el, accounts } = setup(url => {
    if (!up) throw new TypeError('offline');
    return url.endsWith('health') ? health('u') : saved();
  });
  await account.load();
  await account.report(finished());
  assert.deepEqual(accounts, []);
  up = true;
  await account.report(finished());
  assert.deepEqual(accounts, ['u']);
  assert.equal(el.hidden, false);
});

test('opening and closing menus keeps the same elements, so focus is not lost', async () => {
  const { account, writes } = setup(() => health('u'));
  await account.load();
  const before = writes();
  for (const inMenu of [false, true, true, false]) account.showInMenu(inMenu);
  assert.equal(writes(), before);
});

test('a missing API, a network failure and a page instead of JSON all leave the control hidden', async () => {
  for (const respond of [() => new Response('', { status: 503 }), () => { throw new TypeError('offline'); }, () => new Response('<!doctype html>')]) {
    const { account, el } = setup(respond);
    await account.load();
    assert.equal(el.hidden, true);
  }
});

test('a failed report only leaves a note, and an ended session brings back the sign-in link', async () => {
  let user = 'u', reply = () => { throw new TypeError('offline'); };
  const { account, el } = setup(url => (url.endsWith('health') ? health(user) : reply()));
  await account.load();
  await account.report(finished());
  assert.match(el.innerHTML, /LAST MATCH NOT SAVED.*SIGN OUT/);
  reply = () => new Response('', { status: 429 });
  await account.report(finished());
  assert.match(el.innerHTML, /LAST MATCH NOT SAVED/);
  reply = saved;
  await account.report(finished());
  assert.match(el.innerHTML, /SAVING MATCH RESULTS/);
  user = null;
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
