// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const ana = '11111111-1111-4111-8111-111111111111';
const cam = '22222222-2222-4222-8222-222222222222';
const health = (user: string | null) => Response.json({ user, role: user ? 'member' : 'public' });
const fetcher = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('fetch', fetcher);
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});
afterEach(() => { vi.unstubAllGlobals(); fetcher.mockReset(); });

async function start(user: string | null) {
  const identity = await import('../frontend/src/identity.js');
  fetcher.mockImplementation(async () => health(user));
  identity.startIdentity();
  await vi.waitFor(() => expect(identity.currentIdentity().status).not.toBe('loading'));
  return identity;
}

test('follows an account change in another tab and keeps the page through a failed check', async () => {
  const { currentIdentity } = await start(ana);
  expect(currentIdentity().user).toEqual({ id: ana });
  const before = currentIdentity();
  fetcher.mockRejectedValue(new TypeError('offline'));
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  expect(currentIdentity()).toBe(before);
  fetcher.mockImplementation(async () => health(cam));
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(currentIdentity().user).toEqual({ id: cam }));
  fetcher.mockImplementation(async () => health(null));
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(currentIdentity().status).toBe('signed-out'));
});

test('drops an answer once a newer check has started, whichever arrives first', async () => {
  const { currentIdentity, refreshIdentity } = await start(ana);
  const answers: ((response: Response | Error) => void)[] = [];
  fetcher.mockImplementation(() => new Promise((resolve, reject) => {
    answers.push((response) => response instanceof Error ? reject(response) : resolve(response));
  }));
  let checks = [refreshIdentity(), refreshIdentity()];
  answers[1](health(cam));
  await checks[1];
  answers[0](health(ana));
  await checks[0];
  expect(currentIdentity().user).toEqual({ id: cam });

  checks = [refreshIdentity(), refreshIdentity()];
  answers[2](health(ana));
  await checks[0];
  expect(currentIdentity().user).toEqual({ id: cam });
  answers[3](health(null));
  await checks[1];
  expect(currentIdentity().status).toBe('signed-out');
});

test('a superseded failure cannot end the first check early', async () => {
  const { currentIdentity, refreshIdentity } = await import('../frontend/src/identity.js');
  let fail = () => {};
  fetcher.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new TypeError('offline')); }));
  fetcher.mockImplementation(async () => health(ana));
  const first = refreshIdentity();
  const second = refreshIdentity();
  fail();
  await first;
  await second;
  expect(currentIdentity().user).toEqual({ id: ana });
});

test('puts back only this app\'s own page after sign-in', async () => {
  const { restoreSignInLocation } = await start(null);
  const saved = (url: string) => sessionStorage.setItem('smart-home.auth.return', url);
  saved(`${location.origin}/smart-home/simulator?mode=live`);
  restoreSignInLocation();
  expect(location.pathname + location.search).toBe('/smart-home/simulator?mode=live');
  for (const url of ['https://example.org/smart-home', `${location.origin}/_commons/logout`, 'not a url']) {
    history.replaceState(null, '', '/');
    saved(url);
    restoreSignInLocation();
    expect(location.pathname).toBe('/');
    expect(sessionStorage).toHaveLength(0);
  }
});
