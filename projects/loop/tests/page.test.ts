// @vitest-environment jsdom
// The real page script, with a fake API, on a page that cannot draw or play sound.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import library from '../library.json';

declare const document: any, window: any, HTMLElement: any, HTMLCanvasElement: any;
type Sent = { path: string; body: any; account: string | null; answer: (data: unknown, status?: number) => Promise<void> };

const ann = '10000000-0000-4000-8000-00000000000a';
const bob = '10000000-0000-4000-8000-00000000000b';
const rawHtml = readFileSync('index.html', 'utf8');
const $ = (selector: string) => document.querySelector(selector);
const film = (id: string, more = {}) => ({ ...library[0], id, title: id, personal: true, liked: false, saved: false, watched: null, ...more });
const flush = () => vi.advanceTimersByTimeAsync(0);

let sent: Sent[];
let user: string | null;
let listeners: [any, string, any][];

const waiting = (match: (request: Sent) => boolean) => sent.filter(match);
const feeds = () => waiting(({ path, body }) => path === '/api/feed' && !body);
const generations = () => waiting(({ body }) => body?.kind === 'generate');
const feedOf = (account: string | null, films: object[], previous: object[] = []) => ({ feed: films, previous, account, generation: true });
const many = (name: string, more = {}) => Array.from({ length: 70 }, (_, n) => film(`${name} ${n}`, more));

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  sent = [];
  user = ann;
  listeners = [];
  const parsed = new window.DOMParser().parseFromString(rawHtml, 'text/html');
  for (const el of parsed.querySelectorAll('script, link')) el.remove();
  document.documentElement.innerHTML = parsed.documentElement.innerHTML;
  vi.stubGlobal('fetch', (url: string, init: any = {}) => {
    const path = url.split('?')[0];
    if (path === '/api/loop/health') return Promise.resolve(Response.json({ status: 'ok', user_id: user, role: user ? 'member' : 'public' }));
    if (path === '/_commons/logout') { user = null; return Promise.resolve(new Response(null, { status: 204 })); }
    return new Promise((resolve) => sent.push({
      path, body: init.body && JSON.parse(init.body), account: init.headers?.['X-Loop-Account'] ?? null,
      answer: async (data, status = 200) => { resolve(Response.json(data, { status })); await flush(); },
    }));
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
    get: () => () => ({ width: 1, addColorStop() {} }), set: () => true,
  });
  HTMLElement.prototype.animate = () => {
    const animation: any = { cancel() { animation.onfinish = null; } };
    setTimeout(() => animation.onfinish?.(), 215);
    return animation;
  };
  // Each test loads its own copy of the page script, so an earlier copy must stop listening.
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((...args: any[]) => {
      listeners.push([target, args[0], args[1]]);
      add(...args);
    });
  }
  await import('../main.js');
  await flush();
});
afterEach(() => {
  for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const title = () => $('#title').textContent;
const next = async () => { $('#next').click(); await vi.advanceTimersByTimeAsync(250); };
const tab = async (name: string) => { $(`[data-tab=${name}]`).click(); await flush(); };
const steer = async (note: string) => {
  $('#note').value = note;
  $('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await flush();
};
const resume = async () => { document.dispatchEvent(new window.Event('visibilitychange')); await flush(); };

/** Nothing of Ann's is on screen, in the feed or in either tab. */
async function expectOnlyBob() {
  expect(title()).toBe('bob 0');
  expect($('#stage').hidden).toBe(false);
  for (const name of ['liked', 'saved']) {
    await tab(name);
    expect($('#empty').hidden, name).toBe(false);
  }
  await tab('feed');
  for (let n = 1; n < 6; n++) {
    await next();
    expect(title()).toMatch(/^bob /);
  }
}

test('a 409 drops the old account and ignores the film still being made for it', async () => {
  await feeds()[0].answer(feedOf(ann, many('ann', { liked: true, saved: true })));
  expect(title()).toBe('ann 0');
  await steer('a secret heist');
  const [making] = generations();
  expect(making).toMatchObject({ account: ann, body: { note: 'a secret heist' } });
  $('#note').value = 'a private draft';

  user = bob;
  $('#liked').click();
  await flush();
  await sent.at(-1)?.answer({ error: 'Your account changed' }, 409);
  expect($('#stage').hidden).toBe(true);
  expect($('#note').value).toBe('');
  expect($('form button').disabled).toBe(false);

  // The film arrives twice over: before the new feed has loaded, and after.
  await making.answer({ films: [film('ann secret')] });
  expect($('#stage').hidden).toBe(true);
  expect(feeds()).toHaveLength(2);
  await feeds()[1].answer(feedOf(bob, many('bob')));
  await expectOnlyBob();
  expect(sent.at(-1)?.account).toBe(bob);
});

test('a film that arrives after the new account has loaded is ignored too', async () => {
  await feeds()[0].answer(feedOf(ann, many('ann')));
  await steer('a heist');
  const [making] = generations();
  user = bob;
  await resume();
  expect(feeds()).toHaveLength(2);
  await feeds()[1].answer(feedOf(bob, many('bob')));
  await making.answer({ films: [film('ann secret')] });
  await expectOnlyBob();
  // The old request finishing must not unlock or relabel the new account's form.
  await steer('mine');
  expect($('form button').disabled).toBe(true);
  expect(generations().at(-1)).toMatchObject({ account: bob, body: { note: 'mine' } });
});

test('late failures for the old account neither show nor switch accounts again', async () => {
  await feeds()[0].answer(feedOf(ann, many('ann')));
  $('#liked').click();
  await steer('a heist');
  const [like, making] = sent.slice(-2);
  user = bob;
  await resume();
  expect($('#stage').hidden).toBe(true);
  await like.answer({ error: 'Your account changed' }, 409);
  await making.answer({ error: 'Try again shortly' }, 503);
  expect(feeds()).toHaveLength(2);
  expect($('#note').value).toBe('');
  await feeds()[1].answer(feedOf(bob, many('bob')));
  expect(title()).toBe('bob 0');
});

test('coming back to the tab as the same person changes nothing', async () => {
  await feeds()[0].answer(feedOf(ann, many('ann')));
  await next();
  await resume();
  window.dispatchEvent(Object.assign(new window.Event('pageshow'), { persisted: true }));
  await flush();
  expect(feeds()).toHaveLength(1);
  expect(title()).toBe('ann 1');
});

test('signing out clears the page and loads a visitor feed', async () => {
  await feeds()[0].answer(feedOf(ann, many('ann', { liked: true })));
  const [, signOut] = document.querySelectorAll('#account button');
  expect(signOut.hidden).toBe(false);
  await steer('a heist');
  signOut.click();
  await flush();
  expect($('#stage').hidden).toBe(true);
  await generations()[0].answer({ films: [film('ann secret')] });
  await feeds()[1].answer(feedOf(null, many('bob')));
  expect(signOut.hidden).toBe(true);
  await expectOnlyBob();
  expect(sent.at(-1)?.account).toBe('anonymous');
});

test('automatic requests back off while generation fails and recover after a film', async () => {
  await feeds()[0].answer(feedOf(ann, Array.from({ length: 30 }, (_, n) => film(`ann ${n}`))));
  let answered = 0;
  /** Answers every request within ten seconds, and counts them. */
  const run = async (minutes: number, data: unknown, status = 200) => {
    const before = generations().length;
    for (let step = 0; step < minutes * 6; step++) {
      for (const request of generations().slice(answered)) await request.answer(data, status);
      answered = generations().length;
      await vi.advanceTimersByTimeAsync(10_000);
    }
    return generations().length - before;
  };
  // Without the longer waits, half an hour would bring 180 requests.
  const refused = await run(30, { error: 'Try again shortly' }, 503);
  expect(refused).toBeGreaterThanOrEqual(5);
  expect(refused).toBeLessThanOrEqual(8);
  while (generations().length === answered) await vi.advanceTimersByTimeAsync(10_000);
  expect(await run(1, { films: [film('ann new')] })).toBeGreaterThanOrEqual(5);
});
