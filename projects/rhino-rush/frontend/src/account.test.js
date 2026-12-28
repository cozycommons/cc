// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';

const ann = '10000000-0000-4000-8000-000000000001';
const bea = '10000000-0000-4000-8000-000000000002';
const run = { level: 1, score: 0, duration_ms: 1000 };
let user;
let answer;
let health;
let account;

beforeEach(async () => {
  vi.resetModules();
  user = ann;
  answer = () => new Response(null, { status: 201 });
  health = () => Response.json({ user_id: user });
  vi.stubGlobal('fetch', vi.fn(async (path) => (path.endsWith('/health') ? health() : answer())));
  account = await import('./account.js');
});

const posts = () => fetch.mock.calls.filter(([, init]) => init?.method === 'POST');

it('saves nothing for a guest', async () => {
  user = null;
  await account.loadAccount();
  await account.reportRun(run);
  expect(posts()).toEqual([]);
});

it('names the account it shows, and survives the page closing', async () => {
  await account.loadAccount();
  await account.reportRun(run);
  const [[path, init]] = posts();
  expect(path).toBe('/api/rhino-rush/scores');
  expect(init).toMatchObject({ keepalive: true, headers: { 'X-Rhino-Account': ann }, body: JSON.stringify(run) });
});

it('takes up the new account after a switch, without moving the run to it', async () => {
  await account.loadAccount();
  user = bea;
  answer = () => new Response(null, { status: 409 });
  await account.reportRun(run);
  expect(posts()).toHaveLength(1);
  await account.reportRun(run);
  expect(posts()[1][1].headers['X-Rhino-Account']).toBe(bea);
});

it('never fails the game when offline', async () => {
  await account.loadAccount();
  answer = () => { throw new TypeError('offline'); };
  await expect(account.reportRun(run)).resolves.toBeUndefined();
});

it('stops saving after signing out, and stays signed in when that fails', async () => {
  await account.loadAccount();
  answer = () => new Response(null, { status: 503 });
  await expect(account.signOut()).rejects.toThrow();
  await account.reportRun(run);
  expect(posts()).toHaveLength(2);
  answer = () => new Response(null, { status: 204 });
  await account.signOut();
  await account.reportRun(run);
  expect(posts()).toHaveLength(3);
});

it('ignores a check that finishes after signing out', async () => {
  await account.loadAccount();
  const late = Promise.withResolvers();
  health = () => late.promise;
  answer = () => new Response(null, { status: 409 });
  const refused = account.reportRun(run); // starts the check
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  const waiting = account.reportRun(run); // waits for a newer one
  answer = () => new Response(null, { status: 204 });
  await account.signOut();
  late.resolve(Response.json({ user_id: ann }));
  await Promise.all([refused, waiting]);
  await account.reportRun(run);
  expect(posts().map(([path]) => path)).toEqual(['/api/rhino-rush/scores', '/_commons/logout']);
});

it('keeps the newest answer when checks finish out of order', async () => {
  const first = Promise.withResolvers();
  health = () => first.promise;
  const slow = account.loadAccount();
  health = () => Response.json({ user_id: bea });
  await account.loadAccount();
  first.resolve(Response.json({ user_id: ann }));
  await slow;
  await account.reportRun(run);
  expect(posts()[0][1].headers['X-Rhino-Account']).toBe(bea);
});

it.each([
  ['a 503', () => new Response(null, { status: 503 })],
  ['no network', () => { throw new TypeError('offline'); }],
])('checks again on the next run after %s', async (_, fail) => {
  health = fail;
  await account.loadAccount();
  await account.reportRun(run);
  expect(posts()).toEqual([]);
  health = () => Response.json({ user_id: ann });
  await account.reportRun(run);
  expect(posts()).toHaveLength(1);

  // A signed-in player stays signed in through a failed check.
  health = fail;
  await account.loadAccount();
  await account.reportRun(run);
  expect(posts()).toHaveLength(2);
});

it('checks again when back online or shown, until it has an answer', async () => {
  const checks = () => fetch.mock.calls.filter(([path]) => path.endsWith('/health')).length;
  health = () => new Response(null, { status: 503 });
  account.watchAccount();
  await vi.waitFor(() => expect(checks()).toBe(1));
  window.dispatchEvent(new Event('online'));
  expect(checks()).toBe(2);
  health = () => Response.json({ user_id: null });
  document.dispatchEvent(new Event('visibilitychange'));
  expect(checks()).toBe(3);
  await new Promise((resolve) => setTimeout(resolve));
  window.dispatchEvent(new Event('online'));
  document.dispatchEvent(new Event('visibilitychange'));
  await account.reportRun(run);
  expect(checks()).toBe(3);
});
