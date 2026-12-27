import {readFileSync} from 'node:fs';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';

const SCRIPT = readFileSync('../backend/arcade/game_web/cozy-kids-boost.js', 'utf8');
const ORIGIN = 'https://play.example';
const sha = (name) => [...name].map((letter) => letter.charCodeAt(0).toString(16)).join('').padEnd(64, '0');

let stored;
let network;
let answers;
let started;

const cache = {
  match: async (url) => stored.get(new URL(url, ORIGIN).href)?.clone(),
  put: async (url, response) => { stored.set(new URL(url, ORIGIN).href, response); },
  keys: async () => [...stored.keys()].map((url) => ({url})),
  delete: async ({url}) => stored.delete(url),
};

// Runs the real script as a game page of one release would.
function openPage({digest = 'a'.repeat(64), active = true, voices}) {
  const audio = Object.fromEntries(voices.map((name) => [`${name}.mp3`, sha(name)]));
  const config = {digest, active, audio};
  const listeners = {};
  const page = {
    fetch: (url) => { network.push(url); return Promise.resolve(answers(url)); },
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

const wait = (ms) => vi.advanceTimersByTimeAsync(ms);
const asked = () => network.filter((url) => url.includes('/b/'));
const address = (name) => `/arcade/b/${sha(name)}.mp3`;
const voicesOf = (names) => Response.json(names.map((name) => sha(name).slice(0, 16)));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  stored = new Map();
  network = [];
  answers = (url) => (url.endsWith('.json') ? voicesOf([]) : new Response('clip'));
});
afterEach(() => vi.useRealTimers());

it('keeps unchanged clips across a release and drops only the ones no game plays any more', async () => {
  answers = (url) => (url.endsWith('.json') ? voicesOf(['call-cow', 'zh-old', 'call-train']) : new Response('clip'));
  const before = openPage({voices: ['call-cow', 'zh-old']});
  await Promise.all([before.play('call-cow'), before.play('zh-old'), wait(100)]);
  // Another game's clip, and one saved under the address with the package version in it.
  stored.set(ORIGIN + address('call-train'), new Response('clip'));
  stored.set(`${ORIGIN}/arcade/v/${'a'.repeat(64)}/b/${sha('call-cow')}.mp3`, new Response('clip'));

  network = [];
  answers = (url) => (url.endsWith('.json') ? voicesOf(['call-cow', 'zh-new', 'call-train']) : new Response('clip'));
  const after = openPage({digest: 'b'.repeat(64), voices: ['call-cow', 'zh-new']});
  await Promise.all([after.play('call-cow'), after.play('zh-new'), wait(100)]);
  expect(asked()).toEqual([address('zh-new')]);
  expect(started.__cozyBoostStats).toMatchObject({cacheHits: 1, networkFetches: 1});
  expect([...stored.keys()].sort()).toEqual(['call-cow', 'call-train', 'zh-new'].map((name) => ORIGIN + address(name)).sort());

  network = [];
  openPage({digest: 'b'.repeat(64), voices: ['call-cow']});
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
  expect(asked()).toEqual([address('call-cow'), `/arcade/v/${'a'.repeat(64)}/b/${sha('call-cow')}.mp3`]);
  expect([...stored.keys()]).toEqual([ORIGIN + address('call-cow')]);
});
