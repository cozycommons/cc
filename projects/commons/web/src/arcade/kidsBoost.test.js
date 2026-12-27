import {readFileSync} from 'node:fs';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';

const SCRIPT = readFileSync('../backend/arcade/game_web/cozy-kids-boost.js', 'utf8');
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const ORIGIN = 'https://play.example';
const sha = (name) => [...name].map((letter) => letter.charCodeAt(0).toString(16)).join('').padEnd(64, '0');

let stored;
let network;
let answers;
let started;
let live;

const cache = {
  match: async (url) => stored.get(new URL(url, ORIGIN).href)?.clone(),
  put: async (url, response) => { stored.set(new URL(url, ORIGIN).href, response); },
  keys: async () => [...stored.keys()].map((url) => ({url})),
  delete: async ({url}) => stored.delete(url),
};

// Runs the real script as a game page of one release would.
function openPage({digest = A, active = true, voices, audio = Object.fromEntries(voices.map((name) => [`${name}.mp3`, sha(name)]))}) {
  const config = {digest, active, audio};
  const listeners = {};
  const page = {
    fetch: (url, init) => {
      network.push(url);
      return Promise.resolve(url.endsWith('/cozy-kids-active') ? live(url.split('/')[3], init) : answers(url));
    },
    addEventListener: (type, listener) => { (listeners[type] ||= []).push(listener); },
  };
  new Function('window', 'document', 'caches', 'requestIdleCallback', 'requestAnimationFrame', SCRIPT)(
    page,
    {getElementById: () => ({textContent: JSON.stringify(config)})},
    {open: async () => cache},
    (job) => setTimeout(job, 0),
    (job) => setTimeout(job, 0),
  );
  started = page;
  return {play: (name) => page.fetch(`./audio/${name}.mp3`), tap: () => listeners.click.forEach((listener) => listener())};
}

// The server's answer while one release is active.
const activeIs = (digest) => (asking, init) => {
  expect(init).toEqual({cache: 'no-store'});
  return Response.json({active: asking === digest});
};
const wait = (ms) => vi.advanceTimersByTimeAsync(ms);
const asked = () => network.filter((url) => url.includes('/b/'));
const address = (name) => `/arcade/b/${sha(name)}.mp3`;
const voicesOf = (names) => Response.json(names.map((name) => sha(name).slice(0, 16)));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  stored = new Map();
  network = [];
  live = activeIs(A);
  answers = (url) => (url.endsWith('.json') ? voicesOf([]) : new Response('clip'));
});
afterEach(() => vi.useRealTimers());

it('keeps unchanged clips across a release and drops only the ones no game plays any more', async () => {
  answers = (url) => (url.endsWith('.json') ? voicesOf(['call-cow', 'zh-old', 'call-train']) : new Response('clip'));
  const before = openPage({voices: ['call-cow', 'zh-old']});
  await Promise.all([before.play('call-cow'), before.play('zh-old'), wait(100)]);
  // Another game's clip, and one saved under the address with the package version in it.
  stored.set(ORIGIN + address('call-train'), new Response('clip'));
  stored.set(`${ORIGIN}/arcade/v/${A}/b/${sha('call-cow')}.mp3`, new Response('clip'));

  network = [];
  live = activeIs(B);
  answers = (url) => (url.endsWith('.json') ? voicesOf(['call-cow', 'zh-new', 'call-train']) : new Response('clip'));
  const after = openPage({digest: B, voices: ['call-cow', 'zh-new']});
  await Promise.all([after.play('call-cow'), after.play('zh-new'), wait(100)]);
  expect(asked()).toEqual([address('zh-new')]);
  expect(started.__cozyBoostStats).toMatchObject({cacheHits: 1, networkFetches: 1});
  expect([...stored.keys()].sort()).toEqual(['call-cow', 'call-train', 'zh-new'].map((name) => ORIGIN + address(name)).sort());

  network = [];
  openPage({digest: B, voices: ['call-cow']});
  await wait(100);
  expect(network).toEqual([]);
});

it.each([
  ['an older version’s page', {active: false}, () => voicesOf(['call-cow'])],
  ['a failed list', {}, () => new Response('', {status: 503})],
  ['an empty list', {}, () => voicesOf([])],
])('clears nothing out for %s', async (_name, options, list) => {
  stored.set(ORIGIN + address('zh-other'), new Response('clip'));
  answers = (url) => (url.endsWith('.json') ? list() : new Response('clip'));
  openPage({voices: ['call-cow'], ...options});
  await wait(20000);
  expect([...stored.keys()]).toEqual([ORIGIN + address('zh-other')]);
});

it('an older tab leaves a newer release’s clips and marker alone', async () => {
  answers = (url) => (url.endsWith('.json') ? voicesOf(['call-cow']) : new Response('clip'));
  openPage({voices: ['call-cow']});
  // B goes live, saves its clip and clears out before A's turn comes.
  live = activeIs(B);
  stored.set(ORIGIN + address('zh-new'), new Response('clip'));
  localStorage.setItem('cozy-kids-pruned', B);
  await wait(20000);
  expect(network).toContain(`/arcade/v/${A}/cozy-kids-active`);
  expect([...stored.keys()]).toEqual([ORIGIN + address('zh-new')]);
  expect(localStorage.getItem('cozy-kids-pruned')).toBe(B);
});

it('an older tab stops clearing out at the clip where a newer release goes live', async () => {
  answers = (url) => (url.endsWith('.json') ? voicesOf(['call-cow']) : new Response('clip'));
  for (const name of ['zh-one', 'zh-two', 'zh-three']) stored.set(ORIGIN + address(name), new Response('clip'));
  let checks = 0;
  live = (asking, init) => activeIs((checks += 1) > 1 ? B : A)(asking, init);
  openPage({voices: ['call-cow']});
  await wait(20000);
  expect([...stored.keys()]).toEqual(['zh-two', 'zh-three'].map((name) => ORIGIN + address(name)));
  expect(localStorage.getItem('cozy-kids-pruned')).toBeNull();
});

it('an older tab does not write its marker when a newer release goes live after the last clip', async () => {
  answers = (url) => (url.endsWith('.json') ? voicesOf(['call-cow']) : new Response('clip'));
  stored.set(ORIGIN + address('zh-one'), new Response('clip'));
  let checks = 0;
  live = (asking, init) => {
    if ((checks += 1) === 1) return activeIs(A)(asking, init);
    localStorage.setItem('cozy-kids-pruned', B);
    return activeIs(B)(asking, init);
  };
  openPage({voices: ['call-cow']});
  await wait(20000);
  expect([...stored.keys()]).toEqual([]);
  expect(localStorage.getItem('cozy-kids-pruned')).toBe(B);
});

it.each([
  ['fails', () => new Response('', {status: 503})],
  ['is unreachable', () => Promise.reject(new TypeError('offline'))],
])('clears nothing out when the active check %s', async (_name, answer) => {
  answers = (url) => (url.endsWith('.json') ? voicesOf(['call-cow']) : new Response('clip'));
  stored.set(ORIGIN + address('zh-old'), new Response('clip'));
  live = answer;
  openPage({voices: ['call-cow']});
  await wait(20000);
  expect([...stored.keys()]).toEqual([ORIGIN + address('zh-old')]);
  expect(localStorage.getItem('cozy-kids-pruned')).toBeNull();
});

it.each([
  ['has fully arrived', (body) => { body.enqueue(new Uint8Array([2])); body.close(); }, true],
  ['breaks off', (body) => body.error(new TypeError('lost')), false],
])('asks for no other language until the body of the saved one %s', async (_name, finish, saved) => {
  let body;
  answers = (url) => {
    if (url.endsWith('.json')) return voicesOf([]);
    if (url !== address('zh-cat')) return new Response('clip');
    return new Response(new ReadableStream({start(controller) { body = controller; controller.enqueue(new Uint8Array([1])); }}));
  };
  const page = openPage({active: false, voices: ['zh-cat', 'say-cat']});
  const answered = vi.fn();
  page.play('zh-cat').then(answered);
  page.play('say-cat');
  await wait(30000);
  // The game has its answer already, but the clip is still on its way.
  expect(answered).toHaveBeenCalledOnce();
  expect(asked()).toEqual([address('zh-cat')]);
  expect(stored.size).toBe(0);
  finish(body);
  await wait(10);
  expect(asked()).toEqual([address('zh-cat'), address('say-cat')]);
  expect(stored.has(ORIGIN + address('zh-cat'))).toBe(saved);
  if (saved) expect([...new Uint8Array(await stored.get(ORIGIN + address('zh-cat')).arrayBuffer())]).toEqual([1, 2]);
});

it('asks for no other language until every clip of the saved one is here', async () => {
  localStorage.setItem('peekaboo-lang', 'en');
  const held = [];
  answers = (url) => (url.endsWith('.json') ? voicesOf([]) : new Promise((resolve) => { held.push(() => resolve(new Response('clip'))); }));
  const page = openPage({voices: ['zh-cat', 'yue-cat', 'say-cat', 'call-cat']});
  ['zh-cat', 'yue-cat', 'say-cat', 'call-cat'].forEach(page.play);
  await wait(30000);
  expect(asked().sort()).toEqual([address('say-cat'), address('call-cat')].sort());
  held[0]();
  await wait(5000);
  expect(asked()).toHaveLength(2);
  held[1]();
  await wait(0);
  expect(asked()).toHaveLength(4);
});

it('fetches a language at once when the child switches to it', async () => {
  const held = [];
  answers = (url) => (url.endsWith('.json') ? voicesOf([]) : new Promise((resolve) => { held.push(resolve); }));
  const page = openPage({voices: ['zh-cat', 'yue-cat', 'say-cat']});
  ['zh-cat', 'yue-cat', 'say-cat'].forEach(page.play);
  await wait(10);
  expect(asked()).toEqual([address('zh-cat')]);
  localStorage.setItem('peekaboo-lang', 'yue');
  page.tap();
  await wait(10);
  expect(asked()).toEqual([address('zh-cat'), address('yue-cat')]);
});

it('finds a clip through its package when the server no longer knows it by content', async () => {
  answers = (url) => new Response('clip', {status: url.startsWith('/arcade/b/') ? 404 : 200});
  const page = openPage({active: false, voices: ['call-cow']});
  const [clip] = await Promise.all([page.play('call-cow'), wait(100)]);
  expect(clip.ok).toBe(true);
  expect(asked()).toEqual([address('call-cow'), `/arcade/v/${A}/b/${sha('call-cow')}.mp3`]);
  expect([...stored.keys()]).toEqual([ORIGIN + address('call-cow')]);
});

it('plays clips listed by whole address, as older pages do, next to clips listed by hash', async () => {
  const old = `/arcade/v/${A}/b/${sha('call-cow')}.mp3`;
  const far = `https://files.example/b/${sha('zh-far')}.mp3`;
  answers = (url) => new Response('clip', {status: url.includes(sha('call-gone')) ? 404 : 200});
  const page = openPage({active: false, audio: {
    'call-cow.mp3': old, 'zh-far.mp3': far, 'zh-new.mp3': sha('zh-new'), 'call-gone.mp3': `/arcade/v/${A}/b/${sha('call-gone')}.mp3`,
  }});
  const [cow, distant, fresh, gone] = await Promise.all([...['call-cow', 'zh-far', 'zh-new', 'call-gone'].map(page.play), wait(100)]);
  expect([cow.status, distant.status, fresh.status, gone.status]).toEqual([200, 200, 200, 404]);
  expect(network).toEqual([old, far, address('zh-new'), `/arcade/v/${A}/b/${sha('call-gone')}.mp3`]);
  await Promise.all([page.play('call-cow'), page.play('zh-far'), wait(100)]);
  expect(network).toHaveLength(4);
});
