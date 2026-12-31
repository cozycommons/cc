import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { measureApp } from './measureApp.js';

const host = window.location.hostname;
const own = `${window.location.origin}/assets/FishApp-D4bqJAoE.js`;
let listeners;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  localStorage.clear();
  document.body.innerHTML = '';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  listeners = [];
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => { listeners.push([target, type, listener]); add(type, listener, options); });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  document.dispatchEvent(new Event('visibilitychange')); // stops waiting for a heading
  for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });
const sent = async (name) => { await settle(); return fetch.mock.calls.map(([, { body }]) => JSON.parse(body)).filter((event) => event.event_name === `chefs.${name}`); };
const fail = (error, filename = own) => window.dispatchEvent(new ErrorEvent('error', { error, message: error?.message || 'Script error.', filename, lineno: 1, colno: 204 }));
const reject = (reason) => window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }));
const show = (state) => { vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange')); };

it('sends nothing from another host, such as a local build', async () => {
  measureApp('chefs').viewed('a');
  reject(new Error('broke')); // Vitest itself fails on an `error` event that nothing listens for
  await settle();
  expect(fetch).not.toHaveBeenCalled();
});

it('counts each page once, and all of them as one visit without cookies or an account', async () => {
  const visits = measureApp('chefs', { host });
  visits.viewed('a:/');
  visits.viewed('a:/');
  visits.viewed('b:/chefs/fish');
  const views = await sent('page_viewed');
  expect(views).toHaveLength(2);
  expect(new Set(views.map((view) => view.session_id)).size).toBe(1);
  expect(views[0]).toMatchObject({ project: 'chefs', event_type: 'pageview', path: window.location.pathname, metadata: {} });
  expect(fetch.mock.calls[0][0]).toBe('https://api.cozycommons.dev/track/events');
  expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: 'omit', headers: { 'Content-Type': 'application/json' } });
});

it('reports the time until the heading shows, once', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(1234);
  measureApp('chefs', { host });
  document.body.innerHTML = '<p>Loading</p>';
  expect(await sent('page_loaded')).toEqual([]);
  document.body.innerHTML = '<h1>Whole roast fish</h1>';
  await settle();
  document.body.innerHTML = '<h1>Oven roast</h1>';
  expect((await sent('page_loaded')).map((event) => event.metadata)).toEqual([{ load_ms: 1200 }]);
});

it('does not time a page that was hidden while it loaded', async () => {
  measureApp('chefs', { host });
  show('hidden');
  show('visible');
  document.body.innerHTML = '<h1>Whole roast fish</h1>';
  expect(await sent('page_loaded')).toEqual([]);
});

it('reports activity only while the page is on screen', async () => {
  measureApp('chefs', { host });
  vi.advanceTimersByTime(5 * 60 * 1000);
  expect(await sent('activity')).toHaveLength(1);
  show('hidden');
  vi.advanceTimersByTime(10 * 60 * 1000);
  expect(await sent('activity')).toHaveLength(1);
});

it('reports what broke and where, without secrets, up to three different problems', async () => {
  measureApp('chefs', { host });
  const broke = Object.assign(new TypeError('no plan for cook@example.test?token=abcdef'), { stack: `TypeError: x\n    at Fish (${own}:1:204)` });
  fail(broke);
  fail(broke);
  reject(new Error('Load failed'));
  reject('plain words');
  reject(new Error('one too many'));
  const problems = (await sent('page_error')).map((event) => event.metadata);
  expect(problems).toHaveLength(3);
  expect(problems[0]).toEqual({ error: expect.stringMatching(/^TypeError: no plan for <email>/), where: '/assets/FishApp-D4bqJAoE.js:1:204' });
  expect(JSON.stringify(problems)).not.toContain('abcdef');
  expect(problems[2].error).toBe('Error: plain words');
});

it('leaves out problems that are not ours', async () => {
  measureApp('chefs', { host });
  fail(null, '');
  fail(new Error('theirs'), 'https://elsewhere.example/a.js');
  reject(Object.assign(new Error('theirs'), { stack: 'Error\n at chrome-extension://abc/x.js:1:1' }));
  reject(new DOMException('The page moved on', 'AbortError'));
  window.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop completed with undelivered notifications.', filename: own }));
  expect(await sent('page_error')).toEqual([]);
});

it('stays quiet when the counter cannot be reached', async () => {
  fetch.mockRejectedValue(new TypeError('Load failed'));
  measureApp('chefs', { host }).viewed('a');
  expect(await sent('page_viewed')).toHaveLength(1);
  expect(await sent('page_error')).toEqual([]);
});
