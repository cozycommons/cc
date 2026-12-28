import { beforeEach, expect, it, vi } from 'vitest';

const ann = '10000000-0000-4000-8000-000000000001';
const bea = '10000000-0000-4000-8000-000000000002';
const run = { level: 1, score: 0, duration_ms: 1000 };
let user;
let answer;
let account;

beforeEach(async () => {
  vi.resetModules();
  user = ann;
  answer = () => new Response(null, { status: 201 });
  vi.stubGlobal('fetch', vi.fn(async (path) => (path.endsWith('/health') ? Response.json({ user_id: user }) : answer())));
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
