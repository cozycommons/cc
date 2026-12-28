// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchHomeState, resetHomeApiCache, rotateHomeToken } from './smartHomeApi.js';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));
beforeEach(() => resetHomeApiCache());
afterEach(() => vi.unstubAllGlobals());

const as = (id) => ({ auth: { getSession: async () => ({ data: { session: { access_token: `token-${id}`, user: { id } } } }) } });
const home = (name) => ({ ok: true, status: 200, headers: new Headers({ etag: `"${name}"` }), json: async () => ({ name }) });
const sentEtag = () => fetch.mock.lastCall[1].headers['If-None-Match'];

it('reuses the cached home for one account only, even when an answer arrives after a switch', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => home('ana')));
  await fetchHomeState(as('ana'));
  fetch.mockResolvedValue({ ok: false, status: 304 });
  expect(await fetchHomeState(as('ana'))).toEqual({ name: 'ana' });
  expect(sentEtag()).toBe('"ana"');

  let answerAna;
  fetch.mockReturnValueOnce(new Promise((resolve) => { answerAna = resolve; }));
  const late = fetchHomeState(as('ana'));
  await vi.waitFor(() => expect(answerAna).toBeDefined());
  fetch.mockResolvedValue(home('ben'));
  await fetchHomeState(as('ben'));
  expect(sentEtag()).toBeUndefined();
  answerAna(home('ana'));
  await late;
  await fetchHomeState(as('ben'));
  expect(sentEtag()).toBe('"ben"');
});

it('names the shown account when a cookie signs the request, and never beside a token', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => home('cam')));
  await fetchHomeState({ auth: { getSession: async () => ({ data: { session: { user: { id: 'cam' } } } }) } });
  const { headers } = fetch.mock.lastCall[1];
  expect(headers['X-Smart-Home-Account']).toBe('cam');
  expect(headers).not.toHaveProperty('Authorization');
  await fetchHomeState(as('ana'));
  expect(fetch.mock.lastCall[1].headers).not.toHaveProperty('X-Smart-Home-Account');
});

const notModified = { ok: false, status: 304 };
const refusal = (status, code) => ({ ok: false, status, json: async () => ({ detail: 'Refused.', code }) });
function delayed() {
  let answer;
  fetch.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  return { answer: (response) => answer(response) };
}

it('never answers a late 304 with the home of the account that signed in since', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => home('ana')));
  await fetchHomeState(as('ana'));
  const slow = delayed();
  const late = fetchHomeState(as('ana'));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(sentEtag()).toBe('"ana"');
  fetch.mockResolvedValue(home('ben'));
  await fetchHomeState(as('ben'));
  slow.answer(notModified);
  await expect(late).rejects.toMatchObject({ accountChanged: true });

  fetch.mockResolvedValue(notModified);
  expect(await fetchHomeState(as('ben'))).toEqual({ name: 'ben' });
  expect(sentEtag()).toBe('"ben"');
});

it('answers a late 304 with the state its own ETag named, not one cached since', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => home('ana')));
  await fetchHomeState(as('ana'));
  const slow = delayed();
  const late = fetchHomeState(as('ana'));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  fetch.mockResolvedValue(home('ben'));
  await fetchHomeState(as('ben'));
  fetch.mockResolvedValue(home('ana-newer'));
  await fetchHomeState(as('ana'));
  slow.answer(notModified);
  expect(await late).toEqual({ name: 'ana' });
});

it.each([[401, undefined], [409, 'account_changed']])('forgets the cached home after a %s', async (status, code) => {
  vi.stubGlobal('fetch', vi.fn(async () => home('ana')));
  await fetchHomeState(as('ana'));
  fetch.mockResolvedValue(refusal(status, code));
  await expect(rotateHomeToken(as('ana'))).rejects.toMatchObject({ status, accountChanged: true, message: 'Refused.' });
  fetch.mockResolvedValue(home('ana'));
  await fetchHomeState(as('ana'));
  expect(sentEtag()).toBeUndefined();
});

it('keeps the cached home through failures that say nothing about the account', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => home('ana')));
  await fetchHomeState(as('ana'));
  for (const response of [refusal(409, 'data_conflict'), refusal(503)]) {
    fetch.mockResolvedValue(response);
    await expect(fetchHomeState(as('ana'))).rejects.toMatchObject({ accountChanged: false });
  }
  fetch.mockResolvedValue(notModified);
  expect(await fetchHomeState(as('ana'))).toEqual({ name: 'ana' });
});

it('leaves the new account\'s cache alone when the old one is refused late', async () => {
  vi.stubGlobal('fetch', vi.fn());
  const slow = delayed();
  const late = fetchHomeState(as('ana'));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  fetch.mockResolvedValue(home('ben'));
  await fetchHomeState(as('ben'));
  slow.answer(refusal(401));
  await expect(late).rejects.toMatchObject({ accountChanged: true });
  fetch.mockResolvedValue(notModified);
  expect(await fetchHomeState(as('ben'))).toEqual({ name: 'ben' });
});
